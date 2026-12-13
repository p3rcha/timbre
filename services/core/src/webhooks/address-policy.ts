import { lookup as dnsLookup } from "node:dns/promises";
import { isIPv4 } from "node:net";

/**
 * Where a webhook may not point: loopback, private and reserved address
 * space, checked against the address the hostname ACTUALLY resolves to.
 *
 * A hostname-only check (an allowlist of `localhost`/`127.0.0.1`, or refusing
 * a hostname that merely looks internal) is not enough on its own: nothing
 * stops a tenant from registering `https://attacker-controlled.example.com`
 * and pointing its DNS at `169.254.169.254` or a private IP once delivery is
 * already scheduled. This module resolves and checks the real address,
 * called both when an endpoint is registered and again immediately before
 * each delivery attempt -- the second call is what closes DNS rebinding,
 * where the hostname resolves to something safe at registration and to
 * something private by the time the worker actually connects.
 */

export const LOOPBACK_HOSTNAMES = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
  "::1",
  // Docker Desktop's alias for "the host machine" as seen from inside a
  // container -- this engine's own compose stack runs that way in local dev,
  // so `127.0.0.1` inside it names the container itself, never a listener on
  // the host. Same same-machine guarantee loopback names, just spelled for a
  // container's network namespace.
  "host.docker.internal",
]);

export class UnsafeWebhookAddressError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeWebhookAddressError";
  }
}

function ipv4ToInt(ip: string): number {
  return (
    ip
      .split(".")
      .reduce((accumulator, octet) => (accumulator << 8) + Number(octet), 0) >>>
    0
  );
}

function ipv4InRange(ip: string, base: string, prefixLength: number): boolean {
  const mask = prefixLength === 0 ? 0 : (~0 << (32 - prefixLength)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

/**
 * Every IPv4 range a webhook destination must not resolve to: loopback,
 * RFC1918 private space, CGNAT (100.64.0.0/10 -- where a cloud provider's own
 * internal load balancers and metadata endpoints often live), link-local
 * (169.254.0.0/16, home of the cloud metadata address 169.254.169.254),
 * "this network", IETF protocol assignments, benchmarking space and
 * multicast/reserved.
 */
const IPV4_UNSAFE_RANGES: readonly [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function isUnsafeIpv4(address: string): boolean {
  return IPV4_UNSAFE_RANGES.some(([base, prefixLength]) =>
    ipv4InRange(address, base, prefixLength),
  );
}

function isUnsafeIpv6(address: string): boolean {
  const normalized = address.toLowerCase();

  if (normalized === "::" || normalized === "::1") {
    return true;
  }

  // IPv4-mapped (`::ffff:a.b.c.d`): the address a dual-stack resolver hands
  // back for an IPv4 destination reached over an IPv6 socket. Unwrapped and
  // checked as IPv4, or an attacker maps a private IPv4 address into this
  // form and walks straight past an IPv6-only check.
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  const mappedIpv4 = mapped?.[1];
  if (mappedIpv4) {
    return isUnsafeIpv4(mappedIpv4);
  }

  // Link-local (fe80::/10): first 10 bits fixed, which is "fe8"-"feb" in the
  // first three hex digits. Unique local (fc00::/7, RFC4193): first 7 bits
  // fixed, "fc" or "fd" in the first two hex digits.
  return (
    /^fe[89ab]/.test(normalized) ||
    normalized.startsWith("fc") ||
    normalized.startsWith("fd")
  );
}

export interface AddressPolicyOptions {
  /**
   * From `config.webhookAllowLoopbackHttp`. Only ever skips resolution for a
   * hostname already in `LOOPBACK_HOSTNAMES` -- an arbitrary tenant-chosen
   * hostname is always resolved and checked, flag or no flag.
   */
  allowLoopbackHttp: boolean;
}

/**
 * Resolves `url`'s hostname and refuses if any address it resolves to falls
 * in loopback, private, or otherwise non-public space. Call this at
 * registration AND again immediately before every delivery attempt.
 */
export async function assertPublicAddress(
  url: URL,
  options: AddressPolicyOptions,
): Promise<void> {
  if (options.allowLoopbackHttp && LOOPBACK_HOSTNAMES.has(url.hostname)) {
    return;
  }

  let records: { address: string; family: number }[];
  try {
    records = await dnsLookup(url.hostname, { all: true, verbatim: true });
  } catch {
    throw new UnsafeWebhookAddressError(
      `Could not resolve webhook host '${url.hostname}'`,
    );
  }

  if (records.length === 0) {
    throw new UnsafeWebhookAddressError(
      `Webhook host '${url.hostname}' resolved to no addresses`,
    );
  }

  for (const record of records) {
    const unsafe = isIPv4(record.address)
      ? isUnsafeIpv4(record.address)
      : isUnsafeIpv6(record.address);

    if (unsafe) {
      throw new UnsafeWebhookAddressError(
        `Webhook host '${url.hostname}' resolves to a private or reserved address`,
      );
    }
  }
}
