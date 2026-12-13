/**
 * Prepares a Transit key manager for Timbre: enables the Transit engine and
 * creates the key secrets will be sealed under.
 *
 *   docker compose -f compose.yaml -f compose.kms.yaml exec api bun run kms:init
 *
 * Idempotent -- an already-enabled mount and an existing key are both fine, so
 * this can be run before every start without thinking about it.
 *
 * ## What it deliberately does not do
 *
 * It does not create policies, AppRoles or tokens. Those decide WHO may unwrap
 * a certificate, which is the entire security value of moving the key out of
 * the environment, and generating them from a script would hand an operator a
 * scoped-looking setup nobody scoped. The README says what a production policy
 * has to allow; writing it is an operations decision.
 */

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return value.trim();
}

const baseUrl = required("TIMBRE_TRANSIT_URL").replace(/\/+$/, "");
const token = required("TIMBRE_TRANSIT_TOKEN");
const mount = (process.env.TIMBRE_TRANSIT_MOUNT ?? "transit").replace(/^\/+|\/+$/g, "");
const keyName = process.env.TIMBRE_TRANSIT_KEY_NAME ?? "timbre-secrets";

function log(message: string, context: Record<string, unknown> = {}): void {
  console.info(JSON.stringify({ message, ...context }));
}

async function call(
  path: string,
  init: RequestInit,
): Promise<{ status: number; body: string }> {
  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { "x-vault-token": token, "content-type": "application/json", ...(init.headers ?? {}) },
  });
  return { status: response.status, body: await response.text() };
}

async function main(): Promise<number> {
  log("preparing the transit key manager", { baseUrl, mount, keyName });

  // Enable the Transit engine. 400 with "path is already in use" is success.
  const mounted = await call(`/v1/sys/mounts/${mount}`, {
    method: "POST",
    body: JSON.stringify({ type: "transit" }),
  });
  if (mounted.status === 204 || mounted.status === 200) {
    log("transit engine enabled", { mount });
  } else if (mounted.status === 400 && mounted.body.includes("already in use")) {
    log("transit engine already enabled", { mount });
  } else {
    console.error(
      JSON.stringify({ error: "could not enable the transit engine", status: mounted.status }),
    );
    return 1;
  }

  // Create the key. Creating an existing key is a no-op, not an error.
  const created = await call(`/v1/${mount}/keys/${encodeURIComponent(keyName)}`, {
    method: "POST",
    body: JSON.stringify({ type: "aes256-gcm96" }),
  });
  if (created.status !== 204 && created.status !== 200) {
    console.error(
      JSON.stringify({ error: "could not create the transit key", status: created.status }),
    );
    return 1;
  }

  const read = await call(`/v1/${mount}/keys/${encodeURIComponent(keyName)}`, { method: "GET" });
  if (read.status !== 200) {
    console.error(JSON.stringify({ error: "the key was not readable back", status: read.status }));
    return 1;
  }
  const parsed = JSON.parse(read.body) as {
    data?: { latest_version?: number; type?: string };
  };

  log("transit key ready", {
    keyName,
    type: parsed.data?.type,
    latestVersion: parsed.data?.latest_version,
    note:
      "Rotate it with POST /v1/" +
      mount +
      "/keys/" +
      keyName +
      "/rotate, then run `bun run keys:rotate` to move stored rows onto the new version.",
  });
  return 0;
}

process.exit(await main());

export {};
