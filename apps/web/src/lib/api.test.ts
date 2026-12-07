import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  createSseParser,
  effectiveAuthRole,
  subscribeStudioEvents,
  deleteRoute,
  getEnvironment,
  saveCallbacks,
  saveData,
  updateEnvironment,
  upsertRoute,
  VersionConflictError
} from './api.js';

type Call = { url: string; init: RequestInit };
const realFetch = globalThis.fetch;
let calls: Call[] = [];

function stubFetch(respond: (url: string, init: RequestInit) => Response) {
  calls = [];
  globalThis.fetch = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return respond(url, init);
  }) as typeof fetch;
}
const jsonRes = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const header = (c: Call, name: string) =>
  (c.init.headers as Record<string, string> | undefined)?.[name];

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('A6 / D-6: Studio If-Match', () => {
  it('sends the version being edited, not the highest version seen', async () => {
    stubFetch((url) =>
      url.endsWith('/api/environments/e1') && calls.length === 1
        ? jsonRes(200, { environment: { id: 'e1', version: 9 }, status: {} })
        : jsonRes(200, { environment: { id: 'e1', version: 4 }, status: {} })
    );
    await getEnvironment('e1'); // sees version 9
    await updateEnvironment('e1', { name: 'x', version: 99 } as never, 3);
    const put = calls[1]!;
    assert.equal(put.init.method, 'PUT');
    assert.equal(header(put, 'If-Match'), '"3"');
    assert.equal(JSON.parse(String(put.init.body)).version, undefined);
  });

  it('omits If-Match when the edited version is unknown (server answers 428)', async () => {
    stubFetch(() => jsonRes(428, { error: 'If-Match header required' }));
    await assert.rejects(updateEnvironment('e1', { name: 'x' }));
    assert.equal(header(calls[0]!, 'If-Match'), undefined);
  });

  it('route, data and callback saves carry If-Match; 412 becomes VersionConflictError', async () => {
    stubFetch(() => jsonRes(200, { id: 'e1', version: 6 }));
    await upsertRoute('e1', { id: 'r1' } as never, true, 5);
    await upsertRoute('e1', { id: 'r1' } as never, false, 5);
    await deleteRoute('e1', 'r1', 5);
    await saveData('e1', [], 5);
    await saveCallbacks('e1', [], 5);
    assert.deepEqual(
      calls.map((c) => [c.init.method, c.url, header(c, 'If-Match')]),
      [
        ['POST', '/api/environments/e1/routes', '"5"'],
        ['PUT', '/api/environments/e1/routes/r1', '"5"'],
        ['DELETE', '/api/environments/e1/routes/r1', '"5"'],
        ['PUT', '/api/environments/e1/data', '"5"'],
        ['PUT', '/api/environments/e1/callbacks', '"5"']
      ]
    );
    stubFetch(() => jsonRes(412, { error: 'changed', environment: { id: 'e1', version: 7 } }));
    await assert.rejects(saveData('e1', [], 5), (err: unknown) => {
      assert.ok(err instanceof VersionConflictError);
      assert.equal(err.current?.version, 7);
      return true;
    });
  });
});

describe('UI P0-1: Studio events carry the key in a header, never the URL', () => {
  const g = globalThis as unknown as { window?: unknown; localStorage?: unknown };
  afterEach(() => {
    delete g.window;
    delete g.localStorage;
  });

  it('parses SSE: events, multi-line data, comments, CRLF and split chunks', () => {
    const parse = createSseParser();
    assert.deepEqual(parse('event: a\ndata: {"x"'), []);
    assert.deepEqual(parse(':1}\n\n: comment\n\nevent: b\r\ndata: l1\r\ndata: l2\r\n\r\n'), [
      { event: 'a', data: '{"x":1}' },
      { event: 'b', data: 'l1\nl2' }
    ]);
  });

  it('sends Authorization: Bearer, no ?apiKey=, dispatches events and reconnects', async () => {
    g.window = {};
    const apiKey = `test-${globalThis.crypto.randomUUID()}`; // generated per run, not a fixture secret
    g.localStorage = { getItem: () => apiKey, setItem() {}, removeItem() {} };
    let connects = 0;
    stubFetch(() => {
      connects++;
      const enc = new TextEncoder();
      const body = new ReadableStream({
        start(c) {
          c.enqueue(enc.encode('event: heartbeat\ndata: {"type":"heartbeat"}\n\n'));
          c.enqueue(enc.encode('event: runtime.status\ndata: {"statuses":[]}\n\nevent: ignored\ndata: 1\n\n'));
          c.close();
        }
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    const seen: string[] = [];
    const close = subscribeStudioEvents((type) => seen.push(type), { retryBaseMs: 10, retryMaxMs: 20 });
    for (let i = 0; i < 100 && connects < 2; i++) await new Promise((r) => setTimeout(r, 10));
    close();
    assert.ok(connects >= 2, 'reconnected after the stream ended');
    assert.equal(calls[0]!.url, '/api/events');
    assert.ok(!calls.some((c) => c.url.includes('apiKey')), 'no key in the URL');
    assert.equal(header(calls[0]!, 'Authorization'), `Bearer ${apiKey}`);
    assert.deepEqual(seen.slice(0, 2), ['heartbeat', 'runtime.status']);
    assert.ok(!seen.includes('ignored'));
    const after = connects;
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(connects, after, 'closed: no more reconnects');
  });
});

describe('UI P0-2: admin UI only for an admin role', () => {
  it('uses effectiveRole; an unknown role is not admin', () => {
    assert.equal(effectiveAuthRole({ role: null, effectiveRole: 'admin' }), 'admin');
    assert.equal(effectiveAuthRole({ role: 'viewer', effectiveRole: 'viewer' }), 'viewer');
    assert.equal(effectiveAuthRole({ role: null, effectiveRole: null }), null);
    assert.equal(effectiveAuthRole({ role: null }), null, 'older API without effectiveRole: not admin');
  });
});
