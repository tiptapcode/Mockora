import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { createDefaultEnvironment, createDefaultResponse, createDefaultRoute } from '@mockora/shared';
import { IMPORT_LIMITS, importOpenApiAsync, importOpenApiWithSummary, mergeImportedRoutes, OpenApiImportError, routeMatchKey } from './openapi.js';
import { sampleFromSchema, SAMPLE_MAX_DEPTH } from './openapi-sample.js';

const fixture = readFileSync(new URL('../test-fixtures/messages.openapi.yaml', import.meta.url), 'utf8');
const ct = (r: { headers: { key: string; value: string }[] }) =>
  r.headers.find((h) => h.key.toLowerCase() === 'content-type')?.value;

describe('OI-1: OpenAPI import builds real response bodies', () => {
  const { environment, summary } = importOpenApiWithSummary(fixture, createDefaultEnvironment({ routes: [] }));
  const route = (method: string, path: string) => {
    const r = environment.routes.find((x) => x.method === method && x.path === path);
    assert.ok(r, `${method} ${path} imported`);
    return r;
  };

  it('POST /messages: the 200 body is generated from the schema, not a placeholder', () => {
    const r = route('POST', '/messages');
    assert.equal(r.documentation, 'Create a text message');
    const ok = r.responses[0]!;
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.isDefault, true);
    assert.equal(ct(ok), 'application/json');
    assert.equal(ok.bodyFormat, 'json');
    assert.doesNotMatch(ok.body, /"message": "POST \/messages"/);
    const body = JSON.parse(ok.body);
    assert.equal(body.success, true, 'default honoured');
    assert.equal(body.result.message_id, 1, 'minimum honoured');
    assert.equal(body.result.date, '2024-01-01T00:00:00Z', 'format honoured');
    assert.deepEqual(body.result.thread, { id: 42, type: 'private' }, '$ref + example + enum');
    assert.equal(body.result.text, 'Hello', 'allOf members merged');
    assert.equal(body.result.format, 'markdown');
    assert.deepEqual(body.result.sender, { id: 1, email: 'user@example.com', is_service: true }, 'oneOf picks the first');
    assert.equal(body.result.edit_date, 0);
    // Message -> reply_to -> Message is a cycle: cut, not infinite
    assert.equal(body.result.reply_to, undefined);
  });

  it('one response per status: examples (inline and $ref) win, the rest are not default', () => {
    const r = route('POST', '/messages');
    assert.deepEqual(r.responses.map((x) => x.statusCode), [200, 400, 429, 500]);
    assert.deepEqual(r.responses.map((x) => x.isDefault), [true, false, false, false]);
    assert.deepEqual(JSON.parse(r.responses[1]!.body), { success: false, code: 400, description: 'Bad Request: thread not found' });
    assert.equal(JSON.parse(r.responses[2]!.body).code, 429);
    const fallback = r.responses[3]!;
    assert.match(fallback.label, /placeholder/);
    assert.deepEqual(JSON.parse(fallback.body), { _mockora: 'placeholder', reason: 'spec has no example or schema for default' });
  });

  it('XML media types get an XML body and bodyFormat xml', () => {
    const r = route('GET', '/threads/:threadId');
    const res = r.responses[0]!;
    assert.equal(ct(res), 'application/xml');
    assert.equal(res.bodyFormat, 'xml');
    assert.equal(res.body, '<?xml version="1.0" encoding="UTF-8"?>\n<thread>\n  <id>42</id>\n  <type>private</type>\n</thread>');
  });

  it('the summary counts sources and lists placeholders', () => {
    assert.equal(summary.spec, 'openapi-3.0');
    assert.equal(summary.routes, 3);
    assert.equal(summary.responses, 6);
    assert.equal(summary.fromExample, 2);
    assert.equal(summary.fromSchema, 2);
    assert.equal(summary.empty, 1);
    assert.deepEqual(summary.placeholders, ['POST /messages default']);
  });

  it('204 responses are empty with no Content-Type', () => {
    const res = route('GET', '/ping').responses[0]!;
    assert.equal(res.statusCode, 204);
    assert.equal(res.body, '');
    assert.equal(ct(res), undefined);
    assert.equal(res.bodyFormat, 'raw');
  });
});

describe('OI-1: OpenAPI 3.1 and Swagger 2', () => {
  it('3.1: type arrays with null, const, examples arrays', () => {
    const doc = {
      openapi: '3.1.0',
      paths: {
        '/v': {
          get: {
            responses: {
              '201': {
                content: {
                  'application/problem+json': {
                    schema: {
                      type: 'object',
                      properties: {
                        kind: { const: 'v' },
                        n: { type: ['null', 'integer'] },
                        tags: { type: 'array', items: { type: 'string', examples: ['a', 'b'] } },
                        gone: { type: 'null' }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    };
    const { environment, summary } = importOpenApiWithSummary(JSON.stringify(doc), createDefaultEnvironment({ routes: [] }));
    const res = environment.routes[0]!.responses[0]!;
    assert.equal(summary.spec, 'openapi-3.1');
    assert.equal(res.statusCode, 201);
    assert.equal(res.bodyFormat, 'json');
    assert.deepEqual(JSON.parse(res.body), { kind: 'v', n: 0, tags: ['a'], gone: null });
  });

  it('Swagger 2: definitions $ref, produces, examples by mime type, basePath', () => {
    const doc = {
      swagger: '2.0',
      basePath: '/api',
      produces: ['application/json'],
      paths: {
        '/pets/{id}': {
          get: {
            responses: {
              '200': { description: 'ok', schema: { $ref: '#/definitions/Pet' } },
              '404': { description: 'nf', examples: { 'application/json': { error: 'not found' } } }
            }
          }
        }
      },
      definitions: {
        Pet: { type: 'object', properties: { id: { type: 'integer', format: 'int64' }, name: { type: 'string' } } }
      }
    };
    const { environment, summary } = importOpenApiWithSummary(JSON.stringify(doc), createDefaultEnvironment({ routes: [] }));
    const r = environment.routes[0]!;
    assert.equal(summary.spec, 'swagger-2');
    assert.equal(r.path, '/api/pets/:id');
    assert.deepEqual(JSON.parse(r.responses[0]!.body), { id: 1, name: 'Example name' });
    assert.deepEqual(JSON.parse(r.responses[1]!.body), { error: 'not found' });
    assert.equal(summary.placeholders.length, 0);
  });

  it('deeply nested non-recursive schemas stop at the depth cap', () => {
    let schema: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < SAMPLE_MAX_DEPTH + 5; i++) schema = { type: 'object', properties: { child: schema } };
    let v = sampleFromSchema({}, schema) as Record<string, unknown>;
    let depth = 0;
    while (v && typeof v === 'object' && 'child' in v) {
      v = v.child as Record<string, unknown>;
      depth++;
    }
    assert.ok(depth <= SAMPLE_MAX_DEPTH + 1, `depth ${depth}`);
  });
});

describe('TI-1: Try it request samples from requestBody', () => {
  const empty = () => createDefaultEnvironment({ routes: [] });

  it('POST /messages gets a request sample from the requestBody schema; GET routes get none', () => {
    const { environment, summary } = importOpenApiWithSummary(fixture, empty());
    const send = environment.routes.find((r) => r.path === '/messages')!;
    assert.equal(send.requestSample?.contentType, 'application/json');
    assert.deepEqual(JSON.parse(send.requestSample!.body), { recipient_id: 1, text: 'Example text' });
    assert.equal(environment.routes.find((r) => r.path === '/threads/:threadId')!.requestSample, undefined);
    assert.equal(summary.requestSamples, 1);
  });

  it('examples win over the schema; $ref requestBody and media type are honoured', () => {
    const doc = {
      openapi: '3.1.0',
      paths: {
        '/orders': {
          put: { requestBody: { $ref: '#/components/requestBodies/Order' }, responses: { '200': { description: 'ok' } } },
          delete: { requestBody: { content: { 'application/json': { example: { id: 1 } } } }, responses: { '204': { description: 'gone' } } }
        },
        '/notes': {
          post: {
            requestBody: { content: { 'application/xml': { schema: { type: 'object', xml: { name: 'note' }, properties: { text: { type: 'string' } } } } } },
            responses: { '201': { description: 'ok' } }
          }
        }
      },
      components: {
        requestBodies: {
          Order: {
            content: {
              'application/vnd.shop+json': {
                schema: { type: 'object', properties: { qty: { type: 'integer' } } },
                examples: { one: { value: { qty: 3 } } }
              }
            }
          }
        }
      }
    };
    const { environment } = importOpenApiWithSummary(JSON.stringify(doc), empty());
    const put = environment.routes.find((r) => r.method === 'PUT')!;
    assert.deepEqual(put.requestSample, { contentType: 'application/vnd.shop+json', body: JSON.stringify({ qty: 3 }, null, 2) });
    assert.equal(environment.routes.find((r) => r.method === 'DELETE')!.requestSample, undefined);
    const note = environment.routes.find((r) => r.path === '/notes')!;
    assert.equal(note.requestSample?.contentType, 'application/xml');
    assert.match(note.requestSample!.body, /<note>\s*<text>Example text<\/text>\s*<\/note>/);
  });

  it('Swagger 2: the in: body parameter and consumes', () => {
    const doc = {
      swagger: '2.0',
      consumes: ['application/json'],
      paths: {
        '/pets': {
          post: {
            parameters: [{ in: 'body', name: 'pet', schema: { $ref: '#/definitions/Pet' } }],
            responses: { '201': { description: 'ok' } }
          }
        }
      },
      definitions: { Pet: { type: 'object', properties: { name: { type: 'string', example: 'Rex' } } } }
    };
    const { environment } = importOpenApiWithSummary(JSON.stringify(doc), empty());
    assert.deepEqual(JSON.parse(environment.routes[0]!.requestSample!.body), { name: 'Rex' });
  });
});

describe('B2 / L1-L3: import budget, parse errors, precision and request samples', () => {
  const empty = () => createDefaultEnvironment({ routes: [] });
  const one = (schema: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      openapi: '3.0.3',
      paths: { '/x': { post: { requestBody: { content: { 'application/json': { schema } } }, responses: { '200': { content: { 'application/json': { schema } } } } } } },
      ...extra
    });
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (err) {
      assert.ok(err instanceof OpenApiImportError, `not an OpenApiImportError: ${String(err)}`);
      return err.code;
    }
    return 'ok';
  };

  it('L1: unparseable, empty, scalar and alias-bomb sources are invalid_spec', () => {
    const laughs = ['a: &a ["lol","lol","lol","lol","lol","lol","lol","lol","lol"]'];
    for (let i = 0; i < 9; i++) laughs.push(`${String.fromCharCode(98 + i)}: &${String.fromCharCode(98 + i)} [${Array(9).fill(`*${String.fromCharCode(97 + i)}`).join(',')}]`);
    for (const src of ['{"openapi": ', 'just a string', '', '   ', '42', '[1,2]', laughs.join('\n')]) {
      assert.equal(code(() => importOpenApiWithSummary(src, empty())), 'invalid_spec', JSON.stringify(src.slice(0, 40)));
    }
  });

  it('B2: a $ref DAG that explodes is refused fast with import_too_large', () => {
    const schemas: Record<string, unknown> = { L7: { type: 'string' } };
    for (let l = 6; l >= 0; l--) {
      const props: Record<string, unknown> = {};
      for (let i = 0; i < 10; i++) props[`p${i}`] = { $ref: `#/components/schemas/L${l + 1}` };
      schemas[`L${l}`] = { type: 'object', properties: props };
    }
    const started = Date.now();
    assert.equal(code(() => importOpenApiWithSummary(one({ $ref: '#/components/schemas/L0' }, { components: { schemas } }), empty())), 'import_too_large');
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  });

  it('B2: minLength and minItems are capped; a 6000-deep allOf chain terminates', () => {
    const { environment } = importOpenApiWithSummary(
      one({ type: 'object', properties: { s: { type: 'string', minLength: 600_000_000 }, a: { type: 'array', minItems: 1000, items: { type: 'integer' } } } }),
      empty()
    );
    const body = JSON.parse(environment.routes[0]!.responses[0]!.body);
    assert.equal(body.s.length, IMPORT_LIMITS.stringBytes);
    assert.equal(body.a.length, IMPORT_LIMITS.arrayItems);
    const schemas: Record<string, unknown> = { S6000: { type: 'object', properties: { leaf: { type: 'string' } } } };
    for (let i = 5999; i >= 0; i--) schemas[`S${i}`] = { allOf: [{ $ref: `#/components/schemas/S${i + 1}` }] };
    assert.notEqual(code(() => importOpenApiWithSummary(one({ $ref: '#/components/schemas/S0' }, { components: { schemas } }), empty())), 'internal');
  });

  it('B2: sources over 5 MB and bodies over 256 KB are import_too_large', () => {
    const big = `openapi: 3.0.3\n# ${'x'.repeat(IMPORT_LIMITS.sourceBytes)}\npaths: {}\n`;
    assert.equal(code(() => importOpenApiWithSummary(big, empty())), 'import_too_large');
    const fat = JSON.stringify({ openapi: '3.0.3', paths: { '/f': { get: { responses: { '200': { content: { 'text/plain': { example: 'y'.repeat(300 * 1024) } } } } } } } });
    assert.equal(code(() => importOpenApiWithSummary(fat, empty())), 'import_too_large');
  });

  it('L2: integers past 2^53 keep their digits (JSON and YAML)', () => {
    const json = '{"openapi":"3.0.3","paths":{"/n":{"get":{"responses":{"200":{"content":{"application/json":{"example":{"id":12345678901234567890,"small":7}}}}}}}}}';
    assert.match(importOpenApiWithSummary(json, empty()).environment.routes[0]!.responses[0]!.body, /"id": 12345678901234567890\b/);
    const yaml = 'openapi: 3.0.3\npaths:\n  /n:\n    get:\n      responses:\n        "200":\n          content:\n            application/json:\n              example: { id: 12345678901234567890, small: 7 }\n';
    const body = importOpenApiWithSummary(yaml, empty()).environment.routes[0]!.responses[0]!.body;
    assert.match(body, /"id": 12345678901234567890\b/);
    assert.match(body, /"small": 7\b/);
  });

  it('L3: request samples include writeOnly fields and leave out readOnly ones; responses do the opposite', () => {
    const { environment } = importOpenApiWithSummary(
      one({ type: 'object', properties: { id: { type: 'integer', readOnly: true }, pin: { type: 'string', writeOnly: true }, name: { type: 'string' } } }),
      empty()
    );
    const r = environment.routes[0]!;
    assert.deepEqual(JSON.parse(r.requestSample!.body), { pin: 'Example pin', name: 'Example name' });
    assert.deepEqual(JSON.parse(r.responses[0]!.body), { id: 1, name: 'Example name' });
  });

  it('the async import gives the same result and returns only the new routes', async () => {
    const src = one({ type: 'object', properties: { a: { type: 'string' } } });
    const base = createDefaultEnvironment({ routes: [] });
    const a = await importOpenApiAsync(src, base);
    const b = importOpenApiWithSummary(src, base);
    assert.equal(a.routes.length, 1);
    assert.deepEqual(a.summary, b.summary);
    assert.equal(a.routes[0]!.responses[0]!.body, b.routes[0]!.responses[0]!.body);
  });
});

describe('U1: re-import matches method + path', () => {
  const spec = JSON.stringify({
    openapi: '3.0.3',
    paths: {
      '/pets/{petId}': { get: { responses: { '200': { content: { 'application/json': { example: { v: 2 } } } } } } },
      '/new': { post: { requestBody: { content: { 'application/json': { example: { a: 1 } } } }, responses: { '201': { description: 'ok' } } } }
    }
  });
  const existing = () => [
    createDefaultRoute({
      id: 'keep-me',
      method: 'GET',
      path: '/Pets/:id/',
      folderId: 'f1',
      responses: [
        createDefaultResponse({ id: 'gen', body: '{"v":1}', isDefault: true }),
        createDefaultResponse({ id: 'mine', body: 'rule', rules: [{ id: 'r', target: 'query', modifier: 'x', operator: 'equals', value: '1' }] })
      ]
    })
  ];

  it('matching keys ignore case, trailing slash and parameter names', () => {
    assert.equal(routeMatchKey('get', '/Pets/:id/'), routeMatchKey('GET', '/pets/:petId'));
    assert.notEqual(routeMatchKey('GET', '/pets'), routeMatchKey('POST', '/pets'));
  });

  it('skips matches by default; importing twice changes nothing', () => {
    const imported = importOpenApiWithSummary(spec, createDefaultEnvironment({ routes: [] })).routes;
    const once = mergeImportedRoutes(existing(), imported);
    assert.deepEqual(once.skipped, ['GET /pets/:petId']);
    assert.deepEqual(once.added, ['POST /new']);
    assert.equal(once.routes.length, 2);
    assert.equal(once.routes[0]!.responses[0]!.body, '{"v":1}', 'untouched');
    const twice = mergeImportedRoutes(once.routes, imported);
    assert.equal(twice.routes.length, 2);
    assert.deepEqual(twice.added, []);
  });

  it("replace refreshes generated responses and keeps id, folder and the user's rule responses", () => {
    const imported = importOpenApiWithSummary(spec, createDefaultEnvironment({ routes: [] })).routes;
    const r = mergeImportedRoutes(existing(), imported, true);
    assert.deepEqual(r.replaced, ['GET /pets/:petId']);
    const route = r.routes.find((x) => x.id === 'keep-me')!;
    assert.equal(route.folderId, 'f1');
    assert.equal(route.path, '/Pets/:id/');
    assert.deepEqual(JSON.parse(route.responses[0]!.body), { v: 2 });
    assert.ok(route.responses.some((x) => x.id === 'mine'), 'rule response kept');
    assert.ok(!route.responses.some((x) => x.id === 'gen'), 'generated response replaced');
    assert.equal(route.responses.filter((x) => x.isDefault).length, 1);
    const again = mergeImportedRoutes(r.routes, imported, true);
    assert.equal(again.routes.length, r.routes.length);
  });
});

describe('placeholder rule: empty or clearly labelled, never made-up data', () => {
  const importOne = (responses: Record<string, unknown>, method = 'post') =>
    importOpenApiWithSummary(
      JSON.stringify({ openapi: '3.0.3', paths: { '/widgets/{widget_id}/values': { [method]: { responses } } } }),
      createDefaultEnvironment({ routes: [] })
    );
  const desc = (d: string) => ({ description: d });
  const ph = (status: string) => ({ _mockora: 'placeholder', reason: `spec has no example or schema for ${status}` });
  const path = 'POST /widgets/:widget_id/values';

  it('empty vs labelled placeholder, by status and whether content was declared', () => {
    for (const c of [
      {
        name: '201, 202 and 3xx with no content are empty',
        responses: { '201': desc('Created'), '202': desc('Accepted'), '302': desc('Found') },
        want: { 201: '', 202: '', 302: '' },
        empty: 3,
        placeholders: [] as string[]
      },
      {
        name: 'HEAD is empty whatever the status',
        method: 'head',
        responses: { '200': desc('ok') },
        want: { 200: '' },
        empty: 1,
        placeholders: []
      },
      {
        name: '200, 4xx, 5xx and default with nothing to build from get the labelled placeholder',
        responses: { '200': desc('ok'), '404': desc('gone'), '503': desc('err'), default: desc('x') },
        want: { 200: ph('200'), 404: ph('404'), 503: ph('503'), 500: ph('default') },
        empty: 0,
        placeholders: [`${path} 200`, `${path} 404`, `${path} 503`, `${path} default`]
      },
      {
        name: 'a declared media type with no schema is a placeholder, even on 201',
        responses: { '201': { description: 'Created', content: { 'application/json': {} } } },
        want: { 201: ph('201') },
        empty: 0,
        placeholders: [`${path} 201`]
      }
    ]) {
      const { environment, summary } = importOne(c.responses, c.method ?? 'post');
      const got: Record<number, unknown> = {};
      for (const r of environment.routes[0]!.responses) {
        got[r.statusCode] = r.body === '' ? '' : JSON.parse(r.body);
        if (r.body === '') {
          assert.doesNotMatch(r.label, /placeholder/, c.name);
          assert.equal(ct(r), undefined, c.name);
        } else {
          assert.match(r.label, /placeholder \(no schema in spec\)/, c.name);
        }
      }
      assert.deepEqual(got, c.want, c.name);
      assert.equal(summary.empty, c.empty, c.name);
      assert.deepEqual(summary.placeholders, c.placeholders, c.name);
    }
  });

  it('Swagger 2: no schema on a 201 is empty, on a 200 a placeholder', () => {
    const doc = { swagger: '2.0', paths: { '/a': { post: { responses: { '201': { description: 'c' }, '200': { description: 'o' } } } } } };
    const { environment, summary } = importOpenApiWithSummary(JSON.stringify(doc), createDefaultEnvironment({ routes: [] }));
    const [first, second] = environment.routes[0]!.responses;
    assert.equal(first!.statusCode, 200, 'the first 2xx is the default');
    assert.equal(JSON.parse(first!.body)._mockora, 'placeholder');
    assert.equal(second!.body, '');
    assert.equal(summary.placeholders.length, 1);
    assert.equal(summary.empty, 1);
  });
});

describe('sampleFromSchema: realistic, deterministic values', () => {
  const doc = {};
  const obj = (properties: Record<string, unknown>) => sampleFromSchema(doc, { type: 'object', properties }) as Record<string, unknown>;
  const str = (extra: Record<string, unknown> = {}) => ({ type: 'string', ...extra });
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('example, default and enum win over formats and names', () => {
    assert.deepEqual(
      obj({
        email: str({ example: 'ada@lovelace.dev' }),
        name: str({ default: 'Rex' }),
        status: str({ enum: ['open', 'closed'] }),
        id: str({ format: 'uuid', example: 'abc' })
      }),
      { email: 'ada@lovelace.dev', name: 'Rex', status: 'open', id: 'abc' }
    );
  });

  it('format, then property name, then a neutral fallback', () => {
    assert.deepEqual(
      obj({
        name: str({ format: 'email' }),
        id: str({ format: 'uuid' }),
        created: str({ format: 'date-time' }),
        when: str({ format: 'date' }),
        site: str({ format: 'uri' }),
        addr: str({ format: 'ipv4' }),
        addr6: str({ format: 'ipv6' }),
        host: str({ format: 'hostname' })
      }),
      {
        name: 'user@example.com',
        id: '3fa85f64-5717-4562-b3fc-2c963f66afa6',
        created: '2024-01-01T00:00:00Z',
        when: '2024-01-01',
        site: 'https://example.com',
        addr: '192.0.2.1',
        addr6: '2001:db8::1',
        host: 'example.com'
      }
    );

    const named = obj({
      uuid: str(), id: str(), owner_id: str(), camelCaseId: str(),
      name: str(), first_name: str(), email: str(), website_url: str(), avatar: str(),
      created_on: str(), updated_at: str(), birth_date: str(), slug: str(), message: str(), type: str(),
      mystery_field: str()
    }) as Record<string, string>;
    for (const k of ['uuid', 'id', 'owner_id', 'camelCaseId']) assert.match(named[k]!, uuid, k);
    assert.notEqual(named.id, named.uuid, 'each field gets its own stable id');
    const expect: Record<string, string> = {
      name: 'Example name', first_name: 'Ada', email: 'user@example.com',
      website_url: 'https://example.com/website', avatar: 'https://example.com/avatar.png',
      created_on: '2024-01-01T00:00:00Z', updated_at: '2024-01-01T00:00:00Z', birth_date: '2024-01-01',
      slug: 'example-slug', message: 'Example message', type: 'standard', mystery_field: 'Example mystery field'
    };
    for (const [k, v] of Object.entries(expect)) assert.equal(named[k], v, k);
  });

  it('numbers follow the property name and stay inside the schema bounds', () => {
    assert.deepEqual(
      obj({
        id: { type: 'integer' },
        page: { type: 'integer' },
        page_size: { type: 'integer' },
        size: { type: 'integer' },
        count: { type: 'integer' },
        created_at: { type: 'integer' },
        plain: { type: 'integer' },
        price: { type: 'number' }
      }),
      { id: 1, page: 1, page_size: 10, size: 3, count: 3, created_at: 1704067200, plain: 0, price: 9.99 }
    );
    assert.equal((obj({ page: { type: 'integer', minimum: 7 } }) as { page: number }).page, 7);
    assert.equal((obj({ page_size: { type: 'integer', maximum: 5 } }) as { page_size: number }).page_size, 5);
    assert.equal((obj({ id: { type: 'integer', minimum: 50 } }) as { id: number }).id, 50);
  });

  it('array items use the singular of the array name; string length is honoured; sampling is deterministic', () => {
    assert.deepEqual(obj({ emails: { type: 'array', items: str() }, entries: { type: 'array', items: str() } }), {
      emails: ['user@example.com'],
      entries: ['Example entry']
    });
    const schema = { type: 'object', properties: { name: str({ maxLength: 4 }), slug: str({ minLength: 20 }) } };
    const a = sampleFromSchema(doc, schema) as { name: string; slug: string };
    assert.equal(a.name, 'Exam');
    assert.equal(a.slug.length, 20);
    assert.deepEqual(sampleFromSchema(doc, schema), a);
  });

  it('a type property next to an error object is "error"', () => {
    assert.deepEqual(
      sampleFromSchema(doc, {
        type: 'object',
        properties: {
          type: str(),
          error: { type: 'object', properties: { message: str(), detail: str(), data: { type: 'object', additionalProperties: true } } }
        }
      }),
      { type: 'error', error: { message: 'Example message', detail: 'Example detail', data: {} } }
    );
  });

  it('a discriminator property is the mapping key, else the schema name (OpenAPI 3 and Swagger 2)', () => {
    const oas3 = {
      components: {
        schemas: {
          Pet: { type: 'object', discriminator: { propertyName: 'kind', mapping: { dog: '#/components/schemas/Dog' } }, properties: { kind: { type: 'string' } } },
          Dog: { allOf: [{ $ref: '#/components/schemas/Pet' }, { type: 'object', properties: { bark: { type: 'boolean' } } }] },
          Cat: { allOf: [{ $ref: '#/components/schemas/Pet' }, { type: 'object', properties: { purr: { type: 'boolean' } } }] }
        }
      }
    };
    assert.deepEqual(sampleFromSchema(oas3, { $ref: '#/components/schemas/Dog' }), { kind: 'dog', bark: true });
    assert.deepEqual(sampleFromSchema(oas3, { $ref: '#/components/schemas/Cat' }), { kind: 'Cat', purr: true });
    const swagger2 = {
      definitions: {
        Entity: { type: 'object', discriminator: 'type', properties: { type: { type: 'string' } } },
        Account: { allOf: [{ $ref: '#/definitions/Entity' }, { type: 'object', properties: { name: { type: 'string' } } }] }
      }
    };
    assert.deepEqual(sampleFromSchema(swagger2, { $ref: '#/definitions/Account' }), { type: 'Account', name: 'Example name' });
  });
});
