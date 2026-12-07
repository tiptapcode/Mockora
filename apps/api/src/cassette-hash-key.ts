import { hkdfSync, randomBytes } from 'node:crypto';

/**
 * H-7: cassette body hashes are HMAC-SHA256 with a per-organization key, so a
 * short body can't be brute-forced back from its hash and hashes can't be
 * correlated across orgs. Per-org keys are derived, never stored:
 *
 *   key(org) = HKDF-SHA256(ikm = master, salt = "mockora/h7/cassette-body-hash/v1",
 *                          info = "org:" + organizationId, 32 bytes)
 *
 * The master is MOCKORA_CASSETTE_HASH_KEY when set; otherwise a random secret
 * generated once per deployment (Postgres `instance_secrets`, or a 0600 file
 * in the data dir on desktop), so hashes stay stable across restarts.
 */
export const HASH_KEY_SALT = 'mockora/h7/cassette-body-hash/v1';
export const HASH_MASTER_SECRET_NAME = 'cassette_hash_master';

export function newMasterSecret() {
  return randomBytes(32).toString('hex');
}

export function deriveOrgHashKey(master: string, organizationId: string): string {
  if (!master) throw new Error('H-7: empty cassette hash master key');
  return Buffer.from(
    hkdfSync('sha256', master, HASH_KEY_SALT, `org:${organizationId}`, 32)
  ).toString('hex');
}

/** Caches the master and per-org keys for the process lifetime. */
export class OrgHashKeys {
  private master: Promise<string> | null = null;
  private perOrg = new Map<string, string>();

  constructor(private readonly loadMaster: () => Promise<string>) {}

  private getMaster() {
    if (!this.master) {
      this.master = this.loadMaster().catch((err) => {
        this.master = null;
        throw err;
      });
    }
    return this.master;
  }

  async forOrg(organizationId: string) {
    const hit = this.perOrg.get(organizationId);
    if (hit) return hit;
    const key = deriveOrgHashKey(await this.getMaster(), organizationId);
    this.perOrg.set(organizationId, key);
    return key;
  }
}
