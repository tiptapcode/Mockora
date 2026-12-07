import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createDefaultResponse,
  createDefaultRoute,
  addOrEnableProtocol,
  createSampleProtocols,
  enableProtocol,
  normalizeEnvironment
} from './index.js';

describe('@mockora/shared defaults', () => {
  it('createDefaultResponse fills static JSON body', () => {
    const r = createDefaultResponse({ label: 'OK', statusCode: 201 });
    assert.equal(r.label, 'OK');
    assert.equal(r.statusCode, 201);
    assert.equal(r.mode, 'static');
    assert.equal(r.isDefault, true);
    assert.ok(r.id);
    assert.ok(r.body.includes('message'));
  });

  it('createDefaultRoute defaults to GET /new-route', () => {
    const route = createDefaultRoute();
    assert.equal(route.method, 'GET');
    assert.equal(route.path, '/new-route');
    assert.equal(route.type, 'http');
    assert.equal(route.responses.length, 1);
  });

  it('createDefaultEnvironment starts empty (no sample APIs)', () => {
    const env = createDefaultEnvironment({ name: 'Demo', port: 4010 });
    assert.equal(env.name, 'Demo');
    assert.equal(env.port, 4010);
    assert.equal(env.sortOrder, 0);
    assert.equal(env.hostname, '0.0.0.0');
    assert.equal(env.routes.length, 0);
    assert.equal(env.folders?.length ?? 0, 0);
    assert.equal(env.data.length, 0);
    assert.equal(env.protocols.graphql.enabled, false);
    assert.equal(env.protocols.soap.enabled, false);
    assert.equal(env.protocols.grpc.enabled, false);
    assert.equal(env.protocols.graphql.sdl, '');
    assert.equal(env.protocols.graphql.operations.length, 0);
    assert.equal(env.protocols.grpc.proto, '');
    assert.equal(env.protocols.grpc.methods.length, 0);
  });

  it('enableProtocol seeds a fresh sample when empty', () => {
    const env = createDefaultEnvironment();
    const next = enableProtocol(env.protocols, 'graphql');
    assert.equal(next.graphql.enabled, true);
    assert.ok(next.graphql.sdl.includes('type Query'));
    assert.ok(next.graphql.operations.length > 0);
    const samples = createSampleProtocols();
    assert.ok(samples.soap.operations.length > 0);
  });

  it('addOrEnableProtocol appends another GraphQL operation when already on', () => {
    const env = createDefaultEnvironment({
      protocols: createSampleProtocols()
    });
    const before = env.protocols.graphql.operations.length;
    const again = addOrEnableProtocol(env.protocols, 'graphql');
    assert.equal(again.protocols.graphql.operations.length, before + 1);
    assert.ok(again.itemId);
  });

  it('normalizeEnvironment migrates legacy single-mode routes', () => {
    const env = normalizeEnvironment({
      id: 'env-1',
      name: 'Legacy',
      port: 4020,
      routes: [
        {
          id: 'r1',
          method: 'GET',
          path: '/ping',
          mode: 'static',
          staticResponse: {
            statusCode: 204,
            headers: { 'x-legacy': '1' },
            body: 'pong'
          }
        }
      ]
    });
    assert.equal(env.id, 'env-1');
    assert.equal(env.routes.length, 1);
    assert.equal(env.routes[0]?.path, '/ping');
    assert.equal(env.routes[0]?.responses[0]?.statusCode, 204);
    assert.equal(env.routes[0]?.responses[0]?.mode, 'static');
  });

  it('normalizeEnvironment keeps modern multi-response routes', () => {
    const env = normalizeEnvironment({
      name: 'Modern',
      routes: [
        createDefaultRoute({
          path: '/x',
          responses: [
            createDefaultResponse({ label: 'A' }),
            createDefaultResponse({ label: 'B', isDefault: false })
          ]
        })
      ]
    });
    assert.equal(env.routes[0]?.responses.length, 2);
    assert.equal(env.routes[0]?.responses[1]?.label, 'B');
  });
});
