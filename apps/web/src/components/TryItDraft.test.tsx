import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { RouteRequestSample } from '@mockora/shared';
import { setupDom } from '../test/dom';

/** TI-1: the Try it draft comes from the selected route, not a fixed example. */
type Harness = Awaited<ReturnType<typeof setupDom>>;
let h: Harness;
let lib: typeof import('../lib/try-it');

const sample: RouteRequestSample = { contentType: 'application/json', body: '{\n  "to": 0,\n  "text": "string"\n}' };
const xml: RouteRequestSample = { contentType: 'application/xml', body: '<note/>' };

describe('Try it request draft (TI-1)', () => {
  before(async () => {
    h = await setupDom();
    lib = await import('../lib/try-it');
  });
  after(() => h.close());

  it('prefills from the route sample; empty without one or for GET, HEAD and DELETE', () => {
    assert.deepEqual(lib.initialTryItDraft('POST', sample), { body: sample.body, contentType: 'application/json' });
    assert.deepEqual(lib.initialTryItDraft('PUT', xml), { body: '<note/>', contentType: 'application/xml' });
    assert.deepEqual(lib.initialTryItDraft('POST', undefined), { body: '', contentType: 'application/json' });
    for (const m of ['GET', 'HEAD', 'DELETE']) assert.equal(lib.initialTryItDraft(m, sample).body, '', m);
  });

  it('Content-Type follows the sample and is only sent with a body', () => {
    assert.deepEqual(lib.tryItHeaders('PUT', { body: '<note/>', contentType: 'application/xml' }), { 'Content-Type': 'application/xml' });
    assert.deepEqual(lib.tryItHeaders('POST', { body: '  ', contentType: 'application/json' }), {});
    assert.deepEqual(lib.tryItHeaders('GET', { body: 'x', contentType: 'text/plain' }), {});
    assert.deepEqual(lib.tryItHeaders('DELETE', { body: '{"id":1}', contentType: '' }), { 'Content-Type': 'application/json' });
    assert.equal(lib.editorLanguageForContentType('application/xml'), 'xml');
    assert.equal(lib.editorLanguageForContentType('text/plain'), 'plaintext');
  });

  it('resets when the route changes but keeps what was typed for the same route', () => {
    let api!: ReturnType<typeof lib.useTryItDraft>;
    function Host(p: { id: string; method: string; s?: RouteRequestSample }) {
      api = lib.useTryItDraft(p.id, p.method, p.s);
      return <pre data-ct={api.contentType}>{api.body}</pre>;
    }
    const view = h.mount(<Host id="a" method="POST" s={sample} />);
    const pre = () => view.container.querySelector('pre')!;
    assert.equal(pre().textContent, sample.body);

    h.act(() => api.setBody('{"typed":true}'));
    view.rerender(<Host id="a" method="POST" s={{ ...sample }} />);
    assert.equal(pre().textContent, '{"typed":true}', 'same route keeps the edit');

    view.rerender(<Host id="b" method="PUT" s={xml} />);
    assert.equal(pre().textContent, '<note/>');
    assert.equal(pre().getAttribute('data-ct'), 'application/xml');

    view.rerender(<Host id="c" method="POST" />);
    assert.equal(pre().textContent, '', 'no sample, no body');
    assert.equal(pre().getAttribute('data-ct'), 'application/json');
    view.unmount();
  });

  describe('path parameters', () => {
    const verb = '/v1/widgets/{widgetId}:archive';

    it('finds {x}, :x and wildcard params once each; the custom verb stays text', () => {
      assert.deepEqual(lib.pathParams(verb).map((p) => p.name), ['widgetId']);
      assert.deepEqual(lib.pathParams('/a/:id/b/{id}/c/:slug?').map((p) => [p.name, p.optional]), [['id', false], ['slug', true]]);
      assert.deepEqual(lib.pathParams('/files/*rest').map((p) => [p.name, p.wildcard]), [['rest', true]]);
      assert.deepEqual(lib.pathParams('/plain/path'), []);
      assert.deepEqual(lib.pathParams('/bad path'), [], 'a path the router rejects has no params to fill');
    });

    it('fills from the sample body (any key casing) and encodes the value', () => {
      const params = lib.pathParams(verb);
      const s: RouteRequestSample = { contentType: 'application/json', body: '{"widget_id": "w 1/x", "n": 1}' };
      const values = lib.sampleParamValues(params, s);
      assert.deepEqual(values, { widgetId: 'w 1/x' });
      assert.deepEqual(lib.fillTryItPath(verb, values), { path: '/v1/widgets/w%201%2Fx:archive', missing: [] });
      assert.deepEqual(lib.sampleParamValues(params, { contentType: 'application/xml', body: '<a/>' }), {});
      assert.deepEqual(lib.sampleParamValues(params, undefined), {});
    });

    it('a missing required value is reported and shown as <name>, never as {name}', () => {
      const r = lib.fillTryItPath(verb, {});
      assert.deepEqual(r.missing, ['widgetId']);
      assert.equal(r.path, '/v1/widgets/<widgetId>:archive');
      assert.doesNotMatch(r.path, /[{}]/);
      assert.deepEqual(lib.fillTryItPath(verb, { widgetId: '   ' }).missing, ['widgetId'], 'blank counts as missing');
      assert.deepEqual(lib.fillTryItPath('/a/:id/b/:id', { id: '7' }), { path: '/a/7/b/7', missing: [] });
    });

    it('optional params may stay empty (the segment goes away); wildcards keep their slashes', () => {
      assert.deepEqual(lib.fillTryItPath('/items/:id?', {}), { path: '/items', missing: [] });
      assert.deepEqual(lib.fillTryItPath('/items/:id?', { id: '9' }), { path: '/items/9', missing: [] });
      assert.deepEqual(lib.fillTryItPath('/files/*rest', { rest: 'a/b c/d' }), { path: '/files/a/b%20c/d', missing: [] });
    });

    it('typed values survive re-renders for the same route; a new route starts from its sample', () => {
      let api!: ReturnType<typeof lib.usePathParams>;
      function Host(p: { id: string; path: string; s?: RouteRequestSample }) {
        api = lib.usePathParams(p.id, p.path, p.s);
        return <pre>{api.filled.path}</pre>;
      }
      const pre = (v: { container: Element }) => v.container.querySelector('pre')!.textContent;
      const view = h.mount(<Host id="a" path={verb} />);
      assert.equal(pre(view), '/v1/widgets/<widgetId>:archive');
      assert.deepEqual(api.filled.missing, ['widgetId']);
      h.act(() => api.setValue('widgetId', 'abc'));
      assert.equal(pre(view), '/v1/widgets/abc:archive');
      view.rerender(<Host id="a" path={verb} />);
      assert.equal(pre(view), '/v1/widgets/abc:archive');
      view.rerender(<Host id="b" path={verb} s={{ contentType: 'application/json', body: '{"widgetId":"from-sample"}' }} />);
      assert.equal(pre(view), '/v1/widgets/from-sample:archive');
      view.unmount();
    });
  });
});
