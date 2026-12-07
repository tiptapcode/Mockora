import type { EnvironmentDefinition } from '@mockora/shared';

/**
 * The body of a Settings save. FD-4: folders (and routes, data, callbacks)
 * are never part of it; they are saved by their own versioned calls, so a
 * Settings save can't put back a folder order changed in another tab. The
 * PUT itself carries If-Match (A6).
 */
export function settingsPatch(
  env: EnvironmentDefinition,
  defaultProtocols: EnvironmentDefinition['protocols']
): Partial<EnvironmentDefinition> {
  return {
    name: env.name,
    port: env.port,
    hostname: env.hostname,
    latencyMs: env.latencyMs,
    cors: env.cors,
    endpointPrefix: env.endpointPrefix,
    proxy: env.proxy,
    tls: env.tls,
    trafficMode: env.trafficMode ?? 'mock',
    cassetteTargetBaseUrl: env.cassetteTargetBaseUrl ?? '',
    cassetteMatchMode: env.cassetteMatchMode ?? 'occurrence',
    protocols: env.protocols ?? defaultProtocols,
    headers: env.headers,
    restoreRuntimeState: env.restoreRuntimeState
  };
}
