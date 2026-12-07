import {
  buildSchema,
  graphql,
  getOperationAST,
  parse,
  specifiedRules,
  validate,
  type GraphQLSchema
} from 'graphql';
import type { GraphQLProtocolConfig, GraphQLOperationMock } from '@mockora/shared';

export interface GraphQLHttpRequest {
  query?: string;
  variables?: Record<string, unknown>;
  operationName?: string | null;
}

export interface GraphQLHttpResult {
  statusCode: number;
  body: unknown;
  matchedOperationId?: string;
}

function parseDataJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return { value: raw };
  }
}

function typeMatches(
  mock: GraphQLOperationMock,
  operationType?: 'query' | 'mutation' | 'subscription' | null
) {
  if (!operationType || !mock.operationType) return true;
  return mock.operationType === operationType;
}

function pickOperation(
  config: GraphQLProtocolConfig,
  operationName: string | null | undefined,
  operationType?: 'query' | 'mutation' | 'subscription' | null
): GraphQLOperationMock | undefined {
  const enabled = config.operations.filter((op) => op.enabled !== false);
  if (!enabled.length) return undefined;

  if (operationName) {
    const named = enabled.filter((op) => op.operationName === operationName);
    const typed = named.find((op) => typeMatches(op, operationType));
    if (typed) return typed;
    if (named[0]) return named[0];
  }

  const anonymous = enabled.filter(
    (op) => !op.operationName || op.operationName === ''
  );
  const anonymousTyped = anonymous.find((op) => typeMatches(op, operationType));
  if (anonymousTyped) return anonymousTyped;

  const typedAny = enabled.find((op) => typeMatches(op, operationType));
  if (typedAny) return typedAny;

  return anonymous[0] ?? enabled[0];
}

function buildRootValue(data: Record<string, unknown>): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    root[key] =
      typeof value === 'function'
        ? value
        : () => value;
  }
  return root;
}

export function compileGraphQLSchema(sdl: string): GraphQLSchema {
  return buildSchema(sdl);
}

/**
 * Execute a GraphQL HTTP request against env protocol config.
 * Prefers operation mocks (JSON `data`); falls back to schema default nulls.
 */
export async function executeGraphQLRequest(
  config: GraphQLProtocolConfig,
  input: GraphQLHttpRequest
): Promise<GraphQLHttpResult> {
  if (!input.query || typeof input.query !== 'string') {
    return {
      statusCode: 400,
      body: { errors: [{ message: 'Must provide query string.' }] }
    };
  }

  let schema: GraphQLSchema;
  try {
    schema = compileGraphQLSchema(config.sdl);
  } catch (error) {
    return {
      statusCode: 500,
      body: {
        errors: [
          {
            message:
              error instanceof Error ? error.message : 'Invalid GraphQL SDL'
          }
        ]
      }
    };
  }

  let document;
  try {
    document = parse(input.query);
  } catch (error) {
    return {
      statusCode: 400,
      body: {
        errors: [
          {
            message: error instanceof Error ? error.message : 'GraphQL parse error'
          }
        ]
      }
    };
  }

  const operation = getOperationAST(document, input.operationName ?? undefined);
  const operationName =
    input.operationName ?? operation?.name?.value ?? null;

  if (operation?.operation === 'subscription') {
    return {
      statusCode: 400,
      body: {
        errors: [
          {
            message:
              'Subscriptions over HTTP are not supported yet. Use query or mutation.'
          }
        ]
      }
    };
  }

  // Introspection short-circuit when disabled
  const isIntrospection = /\b__schema\b|\b__type\b/.test(input.query);
  if (isIntrospection && config.introspection === false) {
    return {
      statusCode: 200,
      body: {
        errors: [{ message: 'GraphQL introspection is disabled for this environment.' }]
      }
    };
  }

  const errors = validate(schema, document, specifiedRules);
  if (errors.length) {
    return {
      statusCode: 200,
      body: { errors: errors.map((e) => ({ message: e.message })) }
    };
  }

  const mock = pickOperation(
    config,
    operationName,
    operation?.operation ?? null
  );
  if (mock) {
    const parsed = parseDataJson(mock.data);
    if (mock.raw && parsed && typeof parsed === 'object') {
      return {
        statusCode: 200,
        body: parsed,
        matchedOperationId: mock.id
      };
    }
    const dataObj =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : { result: parsed };

    const result = await graphql({
      schema,
      source: input.query,
      variableValues: input.variables,
      operationName: operationName ?? undefined,
      rootValue: buildRootValue(dataObj)
    });

    return {
      statusCode: 200,
      body: result,
      matchedOperationId: mock.id
    };
  }

  const result = await graphql({
    schema,
    source: input.query,
    variableValues: input.variables,
    operationName: operationName ?? undefined,
    rootValue: {}
  });

  return { statusCode: 200, body: result };
}

export function parseGraphQLGetQuery(query: Record<string, unknown>): GraphQLHttpRequest {
  const rawVars = query.variables;
  let variables: Record<string, unknown> | undefined;
  if (typeof rawVars === 'string') {
    try {
      variables = JSON.parse(rawVars) as Record<string, unknown>;
    } catch {
      variables = undefined;
    }
  } else if (rawVars && typeof rawVars === 'object') {
    variables = rawVars as Record<string, unknown>;
  }
  return {
    query: typeof query.query === 'string' ? query.query : undefined,
    variables,
    operationName:
      typeof query.operationName === 'string' ? query.operationName : null
  };
}
