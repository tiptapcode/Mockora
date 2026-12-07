/**
 * N-3: suites that need real Postgres / Redis.
 * - configured: a normal describe();
 * - not configured: one top-level test reported as SKIPPED with the reason
 *   (describe({ skip }) is silent: node:test counts it as "skipped 0");
 * - MOCKORA_REQUIRE_INTEGRATION=1 (CI integration job, npm run
 *   test:integration): a missing database / Redis FAILS instead of skipping.
 */
import { describe, it } from 'node:test';

export const integrationRequired = () => process.env.MOCKORA_REQUIRE_INTEGRATION === '1';

/** @param {string} name @param {string | false | null | undefined} missing @param {() => void} fn */
export function gatedDescribe(name, missing, fn) {
  if (!missing) return describe(name, fn);
  if (integrationRequired()) {
    return it(name, () => {
      throw new Error(`${missing}, but MOCKORA_REQUIRE_INTEGRATION=1 requires this suite to run`);
    });
  }
  return it(name, { skip: missing }, () => undefined);
}
