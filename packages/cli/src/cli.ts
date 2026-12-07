#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { MockServer } from '@mockora/runtime';
import { normalizeEnvironment } from '@mockora/shared';
import { runVerify } from './verify.js';

async function main() {
  const [, , command, file, ...rest] = process.argv;
  if (command === 'verify') {
    process.exitCode = await runVerify(process.argv.slice(3));
    return;
  }
  if (command !== 'start' || !file) {
    console.log(`Mockora CLI

Usage:
  mockora start <environment.json> [--port 4010] [--host 0.0.0.0]
  mockora verify --env <id> [--method POST] [--path /charge | --path-regex RE2]
                 [--count N | --at-least N | --at-most N] [--header k:v] [--query k=v]
                 [--body-equals S | --body-contains S | --body-json-path '$.a == 1']
                 [--since ISO] [--epoch E] [--matched-by route|cassette|miss|proxy]
                 [--api URL (MOCKORA_API_URL)] [--key KEY (MOCKORA_API_KEY)]
      Exits 0 when the calls match, 1 when they don't (with a diff), 2 on errors.

  Mocks bind 127.0.0.1 unless --host is given (explicit network exposure).
`);
    process.exit(command ? 1 : 0);
  }

  const raw = JSON.parse(await readFile(file, 'utf8'));
  const env = normalizeEnvironment(Array.isArray(raw) ? raw[0] : raw);
  const portFlag = rest.findIndex((a) => a === '--port');
  if (portFlag >= 0 && rest[portFlag + 1]) {
    env.port = Number(rest[portFlag + 1]);
  }

  // D-2: local mocks are loopback-only unless --host opts in to exposure
  const hostFlag = rest.findIndex((a) => a === '--host');
  const explicitHost = hostFlag >= 0 ? rest[hostFlag + 1] : undefined;
  if (explicitHost) env.hostname = explicitHost;
  const server = new MockServer(env, {
    loopbackOnly: true,
    allowLanBind: Boolean(explicitHost),
    onWarning: (_code, message) => console.warn(message)
  });
  server.onLog((entry) => {
    console.log(
      `[${entry.method}] ${entry.path} -> ${entry.statusCode} (${entry.durationMs}ms) ${entry.mode ?? ''}`
    );
  });
  await server.start();
  console.log(`Mockora listening on http://${server.bindAddress ?? '127.0.0.1'}:${env.port}`);
  if (env.protocols?.graphql?.enabled) {
    console.log(
      `GraphQL ${env.protocols.graphql.path || '/graphql'} on same port`
    );
  }
  if (env.protocols?.soap?.enabled) {
    console.log(`SOAP ${env.protocols.soap.path || '/soap'} on same port`);
  }
  if (server.grpcPort) {
    console.log(`gRPC listening on 127.0.0.1:${server.grpcPort}`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
