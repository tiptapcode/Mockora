import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

/**
 * Outbound (egress) policy for RECORD, proxy, forward-mutate and callbacks (A4).
 *
 * - `enforce: false` (desktop / local mode): no allow-list, no private-range block.
 * - `enforce: true` (server mode): the host must be on the allow-list (an empty
 *   list denies everything), and every resolved address must be public unless
 *   `allowPrivate` is set (MOCKORA_ALLOW_PRIVATE_EGRESS).
 * DNS is resolved once; callers must connect to the returned pinned address.
 */
export type EgressPolicy = {
  enforce: boolean;
  allowHosts: string[];
  allowPrivate: boolean;
};

export const OPEN_EGRESS: EgressPolicy = {
  enforce: false,
  allowHosts: [],
  allowPrivate: true
};

export class EgressDeniedError extends Error {
  readonly status = 403;
  constructor(
    message: string,
    readonly reason:
      | 'scheme'
      | 'not_allow_listed'
      | 'private_address'
      | 'dns_failed'
      | 'invalid_url'
  ) {
    super(message);
    this.name = 'EgressDeniedError';
  }
}

export type ResolvedAddress = { address: string; family: 4 | 6 };

export type ResolvedTarget = {
  url: URL;
  /** First address (kept for callers that only need one). */
  address: string;
  family: 4 | 6;
  /**
   * N-1: every resolved address, in resolver order, de-duplicated. Each one
   * has passed the policy; callers try them in turn and never connect
   * anywhere else (pinned).
   */
  addresses: ResolvedAddress[];
};

/**
 * D-7: address classification uses ipaddr.js (vetted, zero-dependency) and
 * is allow-list shaped: only ranges ipaddr.js calls plain `unicast` are
 * public. Every special-purpose range (loopback, private, link-local, CGNAT,
 * ULA, multicast, reserved, benchmarking, ...) and every IPv6 form that
 * embeds or translates an IPv4 address (IPv4-mapped ::ffff:0:0/96,
 * SIIT ::ffff:0:0:0/96, NAT64 64:ff9b::/96 and 64:ff9b:1::/48, 6to4
 * 2002::/16, Teredo 2001::/32) is non-public, whatever IPv4 it carries.
 */
const cidr6 = (c: string) => ipaddr.IPv6.parseCIDR(c);
const cidr4 = (c: string) => ipaddr.IPv4.parseCIDR(c);

/**
 * D-7 / N-6: the IANA special-purpose registries, listed explicitly so the
 * result does not depend on which ipaddr.js range names a given version
 * knows (1.x has no "discard", "segmentRouting", ...). Anything matching is
 * non-public, on top of ipaddr.js calling it non-unicast.
 */
const EXTRA_V6_BLOCKED: Array<[ipaddr.IPv6, number]> = [
  // IETF-reserved ::/8: unspecified, loopback, IPv4-compatible ::a.b.c.d,
  // ::ffff:0:0:a.b.c.d (SIIT) and the rest; IPv4-mapped ::ffff:0:0/96 too
  cidr6('::/8'),
  // NAT64 well-known and local-use prefixes
  cidr6('64:ff9b::/96'),
  cidr6('64:ff9b:1::/48'),
  // discard-only (RFC 6666) and dummy prefix (RFC 9780)
  cidr6('100::/64'),
  cidr6('100:0:0:1::/64'),
  // IETF protocol assignments: Teredo, benchmarking, ORCHID(v2), AMT, ...
  cidr6('2001::/23'),
  // documentation (RFC 3849, RFC 9637)
  cidr6('2001:db8::/32'),
  cidr6('3fff::/20'),
  // 6to4
  cidr6('2002::/16'),
  // SRv6 SIDs (RFC 9602)
  cidr6('5f00::/16'),
  // ULA, deprecated site-local, link-local, multicast
  cidr6('fc00::/7'),
  cidr6('fec0::/10'),
  cidr6('fe80::/10'),
  cidr6('ff00::/8')
];

const EXTRA_V4_BLOCKED: Array<[ipaddr.IPv4, number]> = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.31.196.0/24',
  '192.52.193.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/4',
  '240.0.0.0/4'
].map(cidr4);

function stripBracketsAndZone(ip: string) {
  let s = ip.trim().replace(/^\[|\]$/g, '');
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  return s;
}

/** True for loopback, private, link-local, CGNAT, ULA, metadata and other non-public ranges. */
export function isPrivateAddress(ip: string): boolean {
  const literal = stripBracketsAndZone(ip);
  // Only canonical literals are classified; anything else is unsafe
  if (!isIP(literal) || !ipaddr.isValid(literal)) return true;
  let parsed: ipaddr.IPv4 | ipaddr.IPv6;
  try {
    parsed = ipaddr.parse(literal);
  } catch {
    return true;
  }
  if (parsed.range() !== 'unicast') return true;
  if (parsed.kind() === 'ipv6') {
    const v6 = parsed as ipaddr.IPv6;
    if (EXTRA_V6_BLOCKED.some((cidr) => v6.match(cidr))) return true;
  } else {
    const v4 = parsed as ipaddr.IPv4;
    if (EXTRA_V4_BLOCKED.some((cidr) => v4.match(cidr))) return true;
  }
  return false;
}

/** Host matches an allow-list entry: exact, or `*.example.com` for subdomains. */
export function hostAllowed(host: string, allowHosts: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '');
  return allowHosts.some((raw) => {
    const entry = raw.trim().toLowerCase().replace(/\.$/, '');
    if (!entry) return false;
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1); // ".example.com"
      return h.endsWith(suffix) && h.length > suffix.length;
    }
    return h === entry;
  });
}

export type LookupFn = (
  hostname: string
) => Promise<Array<{ address: string; family: number }>>;

const defaultLookup: LookupFn = (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

/**
 * Validate a target URL against the policy and resolve it ONCE.
 * Callers connect to `address` (pinned) so a second DNS answer cannot
 * redirect the connection (DNS rebinding).
 */
export async function resolveEgressTarget(
  rawUrl: string,
  policy: EgressPolicy,
  lookup: LookupFn = defaultLookup
): Promise<ResolvedTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new EgressDeniedError(`Invalid upstream URL: ${rawUrl}`, 'invalid_url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EgressDeniedError(`Scheme ${url.protocol} is not allowed`, 'scheme');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (policy.enforce && !hostAllowed(host, policy.allowHosts)) {
    throw new EgressDeniedError(
      `Egress to ${host} is not on the workspace allow-list`,
      'not_allow_listed'
    );
  }
  let addresses: Array<{ address: string; family: number }>;
  const literal = isIP(host);
  if (literal) {
    addresses = [{ address: host, family: literal }];
  } else {
    try {
      addresses = await lookup(host);
    } catch (err) {
      throw new EgressDeniedError(
        `DNS lookup failed for ${host}: ${err instanceof Error ? err.message : String(err)}`,
        'dns_failed'
      );
    }
  }
  if (!addresses.length) {
    throw new EgressDeniedError(`DNS returned no address for ${host}`, 'dns_failed');
  }
  if (policy.enforce && !policy.allowPrivate) {
    const bad = addresses.find((a) => isPrivateAddress(a.address));
    if (bad) {
      throw new EgressDeniedError(
        `Egress to ${host} (${bad.address}) is blocked: private or metadata address`,
        'private_address'
      );
    }
  }
  const seen = new Set<string>();
  const list: ResolvedAddress[] = [];
  for (const a of addresses) {
    if (seen.has(a.address)) continue;
    seen.add(a.address);
    list.push({ address: a.address, family: a.family === 6 || isIP(a.address) === 6 ? 6 : 4 });
  }
  const pick = list[0]!;
  return { url, address: pick.address, family: pick.family, addresses: list };
}
