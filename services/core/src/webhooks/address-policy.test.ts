import { describe, expect, test } from "bun:test";
import { assertPublicAddress, UnsafeWebhookAddressError } from "./address-policy";

/**
 * The core of the SSRF fix: whatever a webhook hostname resolves to, real
 * private and reserved address space must be refused. Every case here uses
 * an IP-literal hostname rather than a name that needs a real lookup --
 * `dns.lookup` resolves an IP literal without touching the network, so these
 * stay deterministic and offline while still exercising the actual range
 * arithmetic `assertPublicAddress` uses in production.
 */
describe("assertPublicAddress", () => {
  const unsafeHosts = [
    ["loopback", "127.0.0.1"],
    ["loopback (other than .1)", "127.5.5.5"],
    ["RFC1918 10/8", "10.1.2.3"],
    ["RFC1918 172.16/12", "172.20.0.1"],
    ["RFC1918 192.168/16", "192.168.1.1"],
    ["CGNAT 100.64/10", "100.64.0.1"],
    ["link-local incl. cloud metadata", "169.254.169.254"],
    ["this network", "0.0.0.0"],
    ["multicast", "224.0.0.1"],
    ["reserved", "240.0.0.1"],
    ["IPv6 loopback", "[::1]"],
    ["IPv6 unspecified", "[::]"],
    ["IPv6 link-local", "[fe80::1]"],
    ["IPv6 unique local (RFC4193)", "[fd00::1]"],
    ["IPv4-mapped IPv6 of a private address", "[::ffff:10.0.0.1]"],
  ] as const;

  for (const [label, host] of unsafeHosts) {
    test(`refuses ${label}`, async () => {
      await expect(
        assertPublicAddress(new URL(`https://${host}/hook`), {
          allowLoopbackHttp: false,
        }),
      ).rejects.toThrow(UnsafeWebhookAddressError);
    });
  }

  const publicHosts = ["8.8.8.8", "1.1.1.1", "203.0.113.5"];

  for (const host of publicHosts) {
    test(`allows a public address (${host})`, async () => {
      await expect(
        assertPublicAddress(new URL(`https://${host}/hook`), {
          allowLoopbackHttp: false,
        }),
      ).resolves.toBeUndefined();
    });
  }

  test("refuses loopback even with allowLoopbackHttp when the hostname isn't in the literal allowlist", async () => {
    // The flag only ever skips resolution for the exact literal spellings in
    // `LOOPBACK_HOSTNAMES` (`localhost`, `127.0.0.1`, `host.docker.internal`,
    // ...) -- a DIFFERENT loopback address, like `127.5.5.5`, is not one of
    // those literals, so it still goes through the real check and is
    // refused, flag or no flag.
    await expect(
      assertPublicAddress(new URL("https://127.5.5.5/hook"), {
        allowLoopbackHttp: true,
      }),
    ).rejects.toThrow(UnsafeWebhookAddressError);
  });

  test("skips resolution for the literal loopback hostname when the flag is on", async () => {
    await expect(
      assertPublicAddress(new URL("http://localhost:9000/hook"), {
        allowLoopbackHttp: true,
      }),
    ).resolves.toBeUndefined();
  });

  test("still resolves and checks the literal loopback hostname when the flag is off", async () => {
    // Without the flag, even `localhost` is resolved and checked like any
    // other hostname -- and since it resolves to a loopback address, it is
    // refused. This is what closes the "enforced for every tenant in
    // production" gap: the dev affordance only exists when explicitly
    // enabled.
    await expect(
      assertPublicAddress(new URL("http://localhost:9000/hook"), {
        allowLoopbackHttp: false,
      }),
    ).rejects.toThrow(UnsafeWebhookAddressError);
  });
});
