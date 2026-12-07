import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  fromOpenApiPath,
  parseRoutePath,
  routePathProblem,
  routePathShape,
  toOpenApiPath,
  toRouterPath
} from './route-path.js';

describe('RP-1 route path syntax', () => {
  it('keeps a custom verb after a param as text', () => {
    const p = '/v1/accounts/:accountId/widgets/:widgetId:archive';
    assert.deepEqual(parseRoutePath(p).filter((t) => t.type !== 'text').map((t) => (t as { name: string }).name), ['accountId', 'widgetId']);
    assert.equal(toRouterPath(p), '/v1/accounts/:"accountId"/widgets/:"widgetId"\\:archive');
  });

  it('converts OpenAPI templates, verbs and resource names', () => {
    assert.equal(fromOpenApiPath('/v1/widgets/{widgetId}:archive'), '/v1/widgets/:widgetId:archive');
    assert.equal(fromOpenApiPath('/v1/{parent}/items:batchGet'), '/v1/:parent/items:batchGet');
    assert.equal(fromOpenApiPath('/v1/{name=projects/*}'), '/v1/*name');
    assert.equal(fromOpenApiPath('/v1/{+name}:get'), '/v1/*name:get');
    assert.equal(fromOpenApiPath('/v1/{user-id}'), '/v1/:user_id');
    assert.equal(toOpenApiPath('/v1/widgets/:widgetId:archive'), '/v1/widgets/{widgetId}:archive');
  });

  it('escapes router syntax in literal text', () => {
    assert.equal(toRouterPath('/a(b)/c!d/e+f/[g]'), '/a\\(b\\)/c\\!d/e\\+f/\\[g\\]');
    assert.equal(toRouterPath('/files/x*y'), '/files/x\\*y');
    assert.equal(toRouterPath('/files/*rest'), '/files/*"rest"');
    assert.equal(toRouterPath('/users/:id?'), '/users{/:"id"}');
  });

  it('a literal ":" at a segment start survives a round trip', () => {
    assert.equal(fromOpenApiPath('/a/\\:b'), '/a/\\:b');
    assert.equal(toRouterPath('/a/\\:b'), '/a/\\:b');
  });

  it('rejects what can never match, with a message', () => {
    assert.match(routePathProblem('/a/{x}{y}') ?? '', /need literal text between/);
    assert.match(routePathProblem('/a?b') ?? '', /cannot contain "\?"/);
    assert.match(routePathProblem('/a b') ?? '', /space/);
    assert.match(routePathProblem('/a/{x') ?? '', /Unclosed/);
    assert.match(routePathProblem('') ?? '', /required/);
    assert.equal(routePathProblem('/ok/:id'), null);
  });

  it('shape ignores param names, case and the trailing slash', () => {
    assert.equal(routePathShape('/Pets/:id/'), routePathShape('/pets/{petId}'));
    assert.notEqual(routePathShape('/k/:id:archive'), routePathShape('/k/:id:restore'));
  });
});
