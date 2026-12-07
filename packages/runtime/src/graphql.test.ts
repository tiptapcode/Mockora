import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createSampleGraphQLConfig } from '@mockora/shared';
import { executeGraphQLRequest } from './graphql.js';

describe('GraphQL protocol', () => {
  it('serves mocked hello query', async () => {
    const config = createSampleGraphQLConfig({ enabled: true });
    const result = await executeGraphQLRequest(config, {
      query: 'query Hello { hello }',
      operationName: 'Hello'
    });
    assert.equal(result.statusCode, 200);
    const body = result.body as { data?: { hello?: string }; errors?: unknown };
    assert.equal(body.data?.hello, 'Hello from Mockora GraphQL');
    assert.equal(body.errors, undefined);
  });

  it('rejects empty query', async () => {
    const config = createSampleGraphQLConfig({ enabled: true });
    const result = await executeGraphQLRequest(config, {});
    assert.equal(result.statusCode, 400);
  });
});
