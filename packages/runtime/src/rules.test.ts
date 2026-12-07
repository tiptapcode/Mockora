import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  createDefaultResponse,
  type ResponseRule,
  type RouteResponse
} from '@mockora/shared';
import { selectResponse } from './rules.js';

function fakeReq(partial: {
  method?: string;
  path?: string;
  query?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: unknown;
}) {
  const headers = partial.headers ?? {};
  return {
    method: partial.method ?? 'GET',
    path: partial.path ?? '/',
    query: partial.query ?? {},
    body: partial.body,
    headers: {
      ...headers,
      cookie: headers.cookie
    },
    header(name: string) {
      const key = Object.keys(headers).find(
        (k) => k.toLowerCase() === name.toLowerCase()
      );
      return key ? headers[key] : undefined;
    }
  } as any;
}

function responseWithRules(
  rules: ResponseRule[],
  opts?: Partial<RouteResponse>
): RouteResponse {
  return createDefaultResponse({
    label: opts?.label ?? 'ruled',
    isDefault: opts?.isDefault ?? false,
    rules,
    rulesOperator: opts?.rulesOperator ?? 'OR',
    ...opts
  });
}

describe('selectResponse', () => {
  it('returns default when no rules match', () => {
    const responses = [
      responseWithRules(
        [
          {
            id: '1',
            target: 'query',
            modifier: 'x',
            operator: 'equals',
            value: '1'
          }
        ],
        { label: 'special' }
      ),
      createDefaultResponse({ label: 'default', isDefault: true })
    ];
    const picked = selectResponse(fakeReq({ query: {} }), responses);
    assert.equal(picked?.label, 'default');
  });

  it('matches query equals rule', () => {
    const responses = [
      responseWithRules(
        [
          {
            id: '1',
            target: 'query',
            modifier: 'status',
            operator: 'equals',
            value: 'fail'
          }
        ],
        { label: 'fail' }
      ),
      createDefaultResponse({ label: 'ok', isDefault: true })
    ];
    const picked = selectResponse(
      fakeReq({ query: { status: 'fail' } }),
      responses
    );
    assert.equal(picked?.label, 'fail');
  });

  it('supports AND operator across rules', () => {
    const responses = [
      responseWithRules(
        [
          {
            id: '1',
            target: 'method',
            modifier: '',
            operator: 'equals',
            value: 'POST'
          },
          {
            id: '2',
            target: 'body',
            modifier: 'cardLast4',
            operator: 'equals',
            value: '4242'
          }
        ],
        { label: 'and-hit', rulesOperator: 'AND' }
      ),
      createDefaultResponse({ label: 'fallback', isDefault: true })
    ];
    assert.equal(
      selectResponse(
        fakeReq({ method: 'POST', body: { cardLast4: '4242' } }),
        responses
      )?.label,
      'and-hit'
    );
    assert.equal(
      selectResponse(
        fakeReq({ method: 'POST', body: { cardLast4: '0000' } }),
        responses
      )?.label,
      'fallback'
    );
  });

  it('matches header contains and regex', () => {
    const responses = [
      responseWithRules(
        [
          {
            id: '1',
            target: 'header',
            modifier: 'x-trace',
            operator: 'contains',
            value: 'abc'
          }
        ],
        { label: 'contains' }
      ),
      responseWithRules(
        [
          {
            id: '2',
            target: 'path',
            modifier: '',
            operator: 'regex',
            value: '^/users/[0-9]+$'
          }
        ],
        { label: 'regex' }
      ),
      createDefaultResponse({ label: 'default', isDefault: true })
    ];
    assert.equal(
      selectResponse(fakeReq({ headers: { 'x-trace': 'zz-abc-zz' } }), responses)
        ?.label,
      'contains'
    );
    assert.equal(
      selectResponse(fakeReq({ path: '/users/42' }), responses)?.label,
      'regex'
    );
  });

  it('returns null when all responses disabled', () => {
    const responses = [
      createDefaultResponse({ enabled: false, label: 'off' })
    ];
    assert.equal(selectResponse(fakeReq({}), responses), null);
  });
});
