import {
  compareEnvironmentsByOrder,
  type EnvironmentDefinition
} from '@mockora/shared';

/**
 * Data-plane in-memory cache of active environment definitions.
 * Hot path for mock serving / control lookups without hitting Postgres.
 */
export class EnvironmentMemoryCache {
  private byId = new Map<string, EnvironmentDefinition>();
  private byWorkspace = new Map<string, Set<string>>();

  get(id: string) {
    return this.byId.get(id) ?? null;
  }

  list(workspaceId?: string) {
    const list = !workspaceId
      ? [...this.byId.values()]
      : [...(this.byWorkspace.get(workspaceId) ?? [])]
          .map((id) => this.byId.get(id))
          .filter((e): e is EnvironmentDefinition => Boolean(e));
    return list.sort(compareEnvironmentsByOrder);
  }

  /**
   * Insert or replace. D-1: writes can complete out of order, so an older
   * version never replaces a newer one already cached.
   */
  upsert(env: EnvironmentDefinition) {
    const prev = this.byId.get(env.id);
    if (
      prev &&
      typeof prev.version === 'number' &&
      typeof env.version === 'number' &&
      env.version < prev.version
    ) {
      return;
    }
    if (prev?.workspaceId) {
      this.byWorkspace.get(prev.workspaceId)?.delete(env.id);
    }
    this.byId.set(env.id, env);
    if (env.workspaceId) {
      const set = this.byWorkspace.get(env.workspaceId) ?? new Set<string>();
      set.add(env.id);
      this.byWorkspace.set(env.workspaceId, set);
    }
  }

  delete(id: string) {
    const prev = this.byId.get(id);
    if (!prev) return false;
    this.byId.delete(id);
    if (prev.workspaceId) {
      this.byWorkspace.get(prev.workspaceId)?.delete(id);
    }
    return true;
  }

  replaceAll(envs: EnvironmentDefinition[]) {
    this.byId.clear();
    this.byWorkspace.clear();
    for (const env of envs) this.upsert(env);
  }

  size() {
    return this.byId.size;
  }
}
