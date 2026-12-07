import type {
  EnvironmentDefinition,
  RequestLogEntry,
  RuntimeStatus
} from '@mockora/shared';
import type { StoreStats } from './api';

/** Avoid JSON.stringify on hot poll/SSE paths */
export function sameStatuses(a: RuntimeStatus[], b: RuntimeStatus[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.environmentId !== y.environmentId ||
      x.running !== y.running ||
      x.port !== y.port ||
      x.startedAt !== y.startedAt ||
      x.baseUrl !== y.baseUrl
    ) {
      return false;
    }
  }
  return true;
}

export function sameEnvs(a: EnvironmentDefinition[], b: EnvironmentDefinition[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x.id !== y.id ||
      x.updatedAt !== y.updatedAt ||
      x.name !== y.name ||
      x.port !== y.port ||
      x.routes.length !== y.routes.length
    ) {
      return false;
    }
  }
  return true;
}

export function sameStore(a: StoreStats | null, b: StoreStats) {
  if (!a) return false;
  return (
    a.mode === b.mode &&
    a.runtime === b.runtime &&
    a.cacheSize === b.cacheSize &&
    a.redis === b.redis &&
    a.postgres === b.postgres
  );
}

export function sameLogs(a: RequestLogEntry[], b: RequestLogEntry[]) {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  if (a.length === 0) return true;
  return (
    a[0]?.id === b[0]?.id &&
    a[0]?.statusCode === b[0]?.statusCode &&
    a[a.length - 1]?.id === b[b.length - 1]?.id
  );
}
