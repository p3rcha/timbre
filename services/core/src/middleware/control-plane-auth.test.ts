import { describe, expect, test } from "bun:test";
import { Hono } from "hono";

import { createControlPlaneAuth } from "./control-plane-auth";

/**
 * The control plane's authentication.
 *
 * This is the highest-privilege surface in the system: it creates accounts and
 * mints the API keys that issue documents on a taxpayer's behalf. So the tests
 * here are about what it REFUSES, not about what it allows -- a bug in this
 * file is not a broken feature, it is one tenant reaching another's
 * certificates.
 */

const TOKEN = "c".repeat(48);

function app(token: string) {
  const routes = new Hono();
  routes.use("*", createControlPlaneAuth({ token }));
  routes.get("/ping", (context) => context.json({ ok: true }));
  return routes;
}

async function get(token: string, header: string | undefined) {
  return app(token).request(
    "/ping",
    header === undefined ? {} : { headers: { authorization: header } },
  );
}

describe("control-plane auth - what it accepts", () => {
  test("the exact token, as a bearer", async () => {
    expect((await get(TOKEN, `Bearer ${TOKEN}`)).status).toBe(200);
  });

  test("the scheme is case-insensitive, as HTTP says", async () => {
    expect((await get(TOKEN, `bearer ${TOKEN}`)).status).toBe(200);
  });
});

describe("control-plane auth - what it refuses", () => {
  test("no header at all", async () => {
    expect((await get(TOKEN, undefined)).status).toBe(401);
  });

  test("a token that is close but wrong", async () => {
    expect((await get(TOKEN, `Bearer ${"c".repeat(47)}d`)).status).toBe(401);
  });

  test("a PREFIX of the real token", async () => {
    // The comparison must not stop at the shorter length and call it a match.
    expect((await get(TOKEN, `Bearer ${TOKEN.slice(0, 20)}`)).status).toBe(401);
  });

  test("the real token with something appended", async () => {
    expect((await get(TOKEN, `Bearer ${TOKEN}x`)).status).toBe(401);
  });

  test("an empty bearer value", async () => {
    expect((await get(TOKEN, "Bearer ")).status).toBe(401);
  });

  test("a different scheme carrying the right token", async () => {
    expect((await get(TOKEN, `Basic ${TOKEN}`)).status).toBe(401);
  });
});

describe("control-plane auth - what it does not leak", () => {
  test("the refusal never echoes what was sent, nor hints at the real token", async () => {
    const response = await get(TOKEN, "Bearer wrong-token-entirely");
    const body = await response.text();

    expect(body).not.toContain("wrong-token-entirely");
    expect(body).not.toContain(TOKEN);
    // Nor the length, which would narrow a search.
    expect(body).not.toContain("48");
  });

  test("the refusal is the same for a missing header and a wrong token", async () => {
    // Different messages would tell a prober whether a token exists at all.
    const missing = await get(TOKEN, undefined);
    const wrong = await get(TOKEN, "Bearer nope");

    expect(await missing.text()).toBe(await wrong.text());
  });
});

describe("control-plane auth - construction", () => {
  test("it refuses to be built without a token", () => {
    // A middleware that guards nothing is worse than an absent route: it looks
    // like protection. The server does not mount the control plane at all when
    // no token is configured, and this is the second line of that same rule.
    expect(() => createControlPlaneAuth({ token: "" })).toThrow();
  });

  test("it refuses a token short enough to guess", () => {
    expect(() => createControlPlaneAuth({ token: "short" })).toThrow(/32/);
  });
});
