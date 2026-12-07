import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { ReflectionService } from '@grpc/reflection';
import type {
  EnvironmentDefinition,
  GrpcMethodMock,
  GrpcProtocolConfig
} from '@mockora/shared';

export interface GrpcServerHandle {
  port: number;
  stop: () => Promise<void>;
}

type MethodDef = {
  originalName?: string;
  path?: string;
  requestStream?: boolean;
  responseStream?: boolean;
};

function resolveGrpcPort(env: EnvironmentDefinition, config: GrpcProtocolConfig): number {
  if (config.port && config.port > 0) return config.port;
  return env.port + 1000;
}

function parseJsonValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return { message: raw };
  }
}

function parseResponseMessages(raw: string): Record<string, unknown>[] {
  const parsed = parseJsonValue(raw);
  if (Array.isArray(parsed)) {
    return parsed.map((item) =>
      item && typeof item === 'object' && !Array.isArray(item)
        ? (item as Record<string, unknown>)
        : { value: item }
    );
  }
  if (parsed && typeof parsed === 'object') {
    return [parsed as Record<string, unknown>];
  }
  return [{ message: String(parsed) }];
}

function findMock(
  methods: GrpcMethodMock[],
  service: string,
  method: string
): GrpcMethodMock | undefined {
  const enabled = methods.filter((m) => m.enabled !== false);
  return (
    enabled.find((m) => m.service === service && m.method === method) ??
    enabled.find(
      (m) =>
        m.method === method &&
        (m.service === service ||
          m.service.endsWith(`.${service}`) ||
          service.endsWith(`.${m.service}`))
    )
  );
}

async function createCredentials(
  config: GrpcProtocolConfig
): Promise<grpc.ServerCredentials> {
  const tls = config.tls;
  if (!tls?.enabled) return grpc.ServerCredentials.createInsecure();
  if (!tls.certPath || !tls.keyPath) {
    throw new Error('gRPC TLS enabled but certPath/keyPath are missing');
  }
  const cert = await readFile(tls.certPath);
  const key = await readFile(tls.keyPath);
  const ca = tls.caPath ? await readFile(tls.caPath) : null;
  // When CA is provided, require & verify client certs (mTLS)
  return grpc.ServerCredentials.createSsl(
    ca,
    [{ cert_chain: cert, private_key: key }],
    Boolean(ca)
  );
}

function rpcDisplayName(methodName: string, def?: MethodDef) {
  return methodName || def?.originalName || def?.path?.split('/').pop() || methodName;
}

/**
 * Start a gRPC mock server (unary + streaming) from env.protocols.grpc.
 * Optional Server Reflection and TLS.
 */
export async function startGrpcServer(
  environment: EnvironmentDefinition,
  onInvoke?: (info: {
    service: string;
    method: string;
    request: unknown;
    response: unknown;
    matchedMethodId?: string;
  }) => void
): Promise<GrpcServerHandle | null> {
  const config = environment.protocols?.grpc;
  if (!config?.enabled) return null;
  if (!config.proto?.trim()) {
    throw new Error('gRPC enabled but proto definition is empty');
  }

  const port = resolveGrpcPort(environment, config);
  const host = environment.hostname || '0.0.0.0';
  const dir = await mkdtemp(join(tmpdir(), 'mockora-proto-'));
  const protoPath = join(dir, 'service.proto');
  await writeFile(protoPath, config.proto, 'utf8');

  const packageDefinition = protoLoader.loadSync(protoPath, {
    keepCase: true,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true
  });
  const loaded = grpc.loadPackageDefinition(packageDefinition) as Record<
    string,
    unknown
  >;

  const server = new grpc.Server();
  let registered = 0;

  const registerService = (pkgPath: string[], node: unknown) => {
    if (node == null) return;
    if (typeof node !== 'object' && typeof node !== 'function') return;

    const maybeService = node as grpc.ServiceClientConstructor;
    if (typeof maybeService === 'function' && maybeService.service) {
      const serviceName =
        (maybeService as { serviceName?: string }).serviceName ||
        [...pkgPath].join('.');
      const impl: Record<string, unknown> = {};

      for (const methodName of Object.keys(maybeService.service)) {
        const def = (maybeService.service as Record<string, MethodDef>)[methodName];
        const rpcName = rpcDisplayName(methodName, def);
        const requestStream = Boolean(def?.requestStream);
        const responseStream = Boolean(def?.responseStream);

        const resolveMock = () =>
          findMock(config.methods, serviceName, rpcName) ??
          findMock(config.methods, serviceName, def?.originalName ?? rpcName);

        if (!requestStream && !responseStream) {
          impl[methodName] = (
            call: grpc.ServerUnaryCall<unknown, unknown>,
            callback: grpc.sendUnaryData<unknown>
          ) => {
            const mock = resolveMock();
            const messages = mock
              ? parseResponseMessages(mock.responseJson)
              : [{ message: `No mock for ${serviceName}.${rpcName}` }];
            const response = messages[0] ?? {};
            onInvoke?.({
              service: serviceName,
              method: rpcName,
              request: call.request,
              response,
              matchedMethodId: mock?.id
            });
            callback(null, response);
          };
        } else if (!requestStream && responseStream) {
          impl[methodName] = (
            call: grpc.ServerWritableStream<unknown, unknown>
          ) => {
            const mock = resolveMock();
            const messages = mock
              ? parseResponseMessages(mock.responseJson)
              : [{ message: `No mock for ${serviceName}.${rpcName}` }];
            onInvoke?.({
              service: serviceName,
              method: rpcName,
              request: call.request,
              response: messages,
              matchedMethodId: mock?.id
            });
            for (const msg of messages) call.write(msg);
            call.end();
          };
        } else if (requestStream && !responseStream) {
          impl[methodName] = (
            call: grpc.ServerReadableStream<unknown, unknown>,
            callback: grpc.sendUnaryData<unknown>
          ) => {
            const requests: unknown[] = [];
            call.on('data', (chunk) => requests.push(chunk));
            call.on('end', () => {
              const mock = resolveMock();
              const messages = mock
                ? parseResponseMessages(mock.responseJson)
                : [{ message: `No mock for ${serviceName}.${rpcName}` }];
              const response = messages[0] ?? {};
              onInvoke?.({
                service: serviceName,
                method: rpcName,
                request: requests,
                response,
                matchedMethodId: mock?.id
              });
              callback(null, response);
            });
            call.on('error', (err) => callback(err as grpc.ServiceError, null));
          };
        } else {
          impl[methodName] = (
            call: grpc.ServerDuplexStream<unknown, unknown>
          ) => {
            const requests: unknown[] = [];
            call.on('data', (chunk) => {
              requests.push(chunk);
            });
            call.on('end', () => {
              const mock = resolveMock();
              const messages = mock
                ? parseResponseMessages(mock.responseJson)
                : [{ message: `No mock for ${serviceName}.${rpcName}` }];
              onInvoke?.({
                service: serviceName,
                method: rpcName,
                request: requests,
                response: messages,
                matchedMethodId: mock?.id
              });
              for (const msg of messages) call.write(msg);
              call.end();
            });
          };
        }
        registered += 1;
      }
      server.addService(maybeService.service, impl as never);
      return;
    }

    if (
      typeof node === 'object' &&
      node &&
      'format' in node &&
      'serialize' in node
    ) {
      return;
    }

    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'service' || key === 'serviceName') continue;
      registerService([...pkgPath, key], value);
    }
  };

  for (const [key, value] of Object.entries(loaded)) {
    registerService([key], value);
  }

  if (!registered) {
    await rm(dir, { recursive: true, force: true });
    throw new Error('gRPC proto did not expose any services/methods');
  }

  if (config.reflection !== false) {
    try {
      const reflection = new ReflectionService(packageDefinition);
      reflection.addToServer(server);
    } catch (err) {
      console.warn(
        '[mockora] gRPC reflection unavailable:',
        err instanceof Error ? err.message : err
      );
    }
  }

  const credentials = await createCredentials(config);

  await new Promise<void>((resolve, reject) => {
    server.bindAsync(`${host}:${port}`, credentials, (err) => {
      if (err) reject(err);
      else resolve();
    });
  });

  return {
    port,
    stop: async () => {
      await new Promise<void>((resolve) => {
        server.tryShutdown(() => resolve());
        setTimeout(() => {
          try {
            server.forceShutdown();
          } catch {
            /* ignore */
          }
          resolve();
        }, 1500).unref?.();
      });
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}

export function grpcPortFor(environment: EnvironmentDefinition): number | undefined {
  const config = environment.protocols?.grpc;
  if (!config?.enabled) return undefined;
  return resolveGrpcPort(environment, config);
}
