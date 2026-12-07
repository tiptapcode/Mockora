import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import {
  createDefaultEnvironment,
  createSampleProtocols
} from '@mockora/shared';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { writeFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MockServer } from './mock-server.js';
import { freePort } from './free-port.test-util.js';

describe('Multi-protocol MockServer', () => {
  const servers: MockServer[] = [];

  after(async () => {
    for (const s of servers) {
      await s.stop().catch(() => undefined);
    }
  });

  it('serves GraphQL and SOAP on the HTTP port', async () => {
    const port = await freePort();
    const env = createDefaultEnvironment({
      port: port,
      protocols: createSampleProtocols()
    });
    env.protocols.graphql.enabled = true;
    env.protocols.soap.enabled = true;
    env.protocols.grpc.enabled = false;

    const server = new MockServer(env);
    servers.push(server);
    await server.start();

    const gql = await fetch(`http://127.0.0.1:${env.port}/graphql`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: 'query Hello { hello }',
        operationName: 'Hello'
      })
    });
    assert.equal(gql.status, 200);
    const gqlJson = (await gql.json()) as { data: { hello: string } };
    assert.equal(gqlJson.data.hello, 'Hello from Mockora GraphQL');

    const soap = await fetch(`http://127.0.0.1:${env.port}/soap`, {
      method: 'POST',
      headers: {
        'content-type': 'text/xml',
        SOAPAction: 'GetQuote'
      },
      body: `<?xml version="1.0"?>
<soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/">
  <soap:Body><GetQuote><symbol>MOCK</symbol></GetQuote></soap:Body>
</soap:Envelope>`
    });
    assert.equal(soap.status, 200);
    const soapText = await soap.text();
    assert.match(soapText, /GetQuoteResponse/);
  });

  it('serves unary gRPC SayHello', async () => {
    const port = await freePort();
    const grpcPort = await freePort();
    const env = createDefaultEnvironment({
      port: port,
      protocols: createSampleProtocols()
    });
    env.protocols.graphql.enabled = false;
    env.protocols.soap.enabled = false;
    env.protocols.grpc.enabled = true;
    env.protocols.grpc.port = grpcPort;

    const server = new MockServer(env);
    servers.push(server);
    await server.start();
    assert.equal(server.grpcPort, grpcPort);

    const dir = await mkdtemp(join(tmpdir(), 'mockora-grpc-test-'));
    const protoPath = join(dir, 'hello.proto');
    await writeFile(protoPath, env.protocols.grpc.proto, 'utf8');
    const def = protoLoader.loadSync(protoPath, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true
    });
    const loaded = grpc.loadPackageDefinition(def) as {
      helloworld: {
        Greeter: new (
          addr: string,
          creds: grpc.ChannelCredentials
        ) => grpc.Client & {
          SayHello: (
            req: { name: string },
            cb: (err: grpc.ServiceError | null, res: { message: string }) => void
          ) => void;
        };
      };
    };
    const client = new loaded.helloworld.Greeter(
      `127.0.0.1:${grpcPort}`,
      grpc.credentials.createInsecure()
    );
    const message = await new Promise<string>((resolve, reject) => {
      client.SayHello({ name: 'Ada' }, (err, res) => {
        if (err) reject(err);
        else resolve(res.message);
      });
    });
    assert.equal(message, 'Hello from Mockora gRPC');
    client.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('serves server-streaming gRPC SayHelloStream', async () => {
    const port = await freePort();
    const grpcPort = await freePort();
    const env = createDefaultEnvironment({
      port: port,
      protocols: createSampleProtocols()
    });
    env.protocols.graphql.enabled = false;
    env.protocols.soap.enabled = false;
    env.protocols.grpc.enabled = true;
    env.protocols.grpc.port = grpcPort;

    const server = new MockServer(env);
    servers.push(server);
    await server.start();

    const dir = await mkdtemp(join(tmpdir(), 'mockora-grpc-stream-'));
    const protoPath = join(dir, 'hello.proto');
    await writeFile(protoPath, env.protocols.grpc.proto, 'utf8');
    const def = protoLoader.loadSync(protoPath, {
      keepCase: true,
      longs: String,
      enums: String,
      defaults: true,
      oneofs: true
    });
    const loaded = grpc.loadPackageDefinition(def) as {
      helloworld: {
        Greeter: new (
          addr: string,
          creds: grpc.ChannelCredentials
        ) => grpc.Client & {
          SayHelloStream: (req: { name: string }) => AsyncIterable<{
            message: string;
          }> & {
            on: (
              ev: string,
              cb: (v?: { message: string } | Error) => void
            ) => void;
          };
        };
      };
    };
    const client = new loaded.helloworld.Greeter(
      `127.0.0.1:${grpcPort}`,
      grpc.credentials.createInsecure()
    );
    const messages = await new Promise<string[]>((resolve, reject) => {
      const out: string[] = [];
      const call = client.SayHelloStream({ name: 'Ada' });
      call.on('data', (msg) => {
        if (msg && typeof msg === 'object' && 'message' in msg) {
          out.push(String((msg as { message: string }).message));
        }
      });
      call.on('error', (err) => reject(err));
      call.on('end', () => resolve(out));
    });
    assert.equal(messages.length, 2);
    assert.match(messages[0]!, /1\/2/);
    assert.match(messages[1]!, /2\/2/);
    client.close();
    await rm(dir, { recursive: true, force: true });
  });
});
