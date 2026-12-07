import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createDefaultResponse,
  createDefaultRoute
} from '@mockora/shared';
import { exportOpenApi, importOpenApi } from './openapi.js';

describe('openapi', () => {
  it('imports OpenAPI JSON paths into routes', () => {
    const env = createDefaultEnvironment({ routes: [] });
    const next = importOpenApi(
      JSON.stringify({
        openapi: '3.0.0',
        paths: {
          '/pets/{id}': {
            get: {
              summary: 'Get pet',
              responses: {
                '200': {
                  content: {
                    'application/json': { example: { id: 1, name: 'Rex' } }
                  }
                }
              }
            }
          }
        }
      }),
      env
    );
    assert.equal(next.routes.length, 1);
    assert.equal(next.routes[0]?.method, 'GET');
    assert.equal(next.routes[0]?.path, '/pets/:id');
    assert.equal(next.routes[0]?.documentation, 'Get pet');
    assert.match(next.routes[0]?.responses[0]?.body ?? '', /Rex/);
  });

  it('imports YAML OpenAPI', () => {
    const env = createDefaultEnvironment({ routes: [] });
    const yaml = `
openapi: 3.0.0
paths:
  /ping:
    get:
      operationId: ping
      responses:
        '200':
          description: ok
`;
    const next = importOpenApi(yaml, env);
    assert.equal(next.routes[0]?.path, '/ping');
  });

  it('exports environment routes as OpenAPI YAML', () => {
    const env = createDefaultEnvironment({
      routes: [
        createDefaultRoute({
          path: '/health',
          responses: [
            createDefaultResponse({
              body: JSON.stringify({ ok: true })
            })
          ]
        }),
        createDefaultRoute({
          method: 'POST',
          path: '/v1/orders',
          responses: [createDefaultResponse({ body: '{}' })]
        })
      ]
    });
    const yaml = exportOpenApi(env);
    assert.match(yaml, /openapi:\s*3\.0/);
    assert.match(yaml, /\/health:/);
    assert.match(yaml, /\/v1\/orders:/);
  });
});
