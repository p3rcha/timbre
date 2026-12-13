import { createMiddleware } from "hono/factory";

export interface AuthenticatedProject {
  id: string;
  name: string;
  rateLimit: number;
  /**
   * The environment this project's key was issued for. Every
   * environment-parameterized route must refuse a path environment that
   * disagrees with this one -- a sandbox key must never reach production
   * issuer configuration, credentials, or the certificate that signs
   * production documents.
   */
  environment: "sandbox" | "production";
}

export interface AuthDependencies {
  findProjectByApiKeyHash(hash: string): Promise<AuthenticatedProject | null>;
  incrementRateLimit(key: string, windowSeconds: number): Promise<number>;
  /**
   * Notes that a valid key was just used (see `api-key-usage.ts`). Not
   * awaited: it is bookkeeping, and the request never waits on it.
   */
  recordApiKeyUse?: (hash: string) => Promise<void>;
}

export interface AuthEnvironment {
  Variables: { project: AuthenticatedProject };
}

export async function hashApiKey(apiKey: string): Promise<string> {
  const input = new TextEncoder().encode(apiKey);
  const digest = await crypto.subtle.digest("SHA-256", input);

  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export function createAuthMiddleware(
  dependencies: AuthDependencies,
  windowSeconds: number,
) {
  return createMiddleware<AuthEnvironment>(async (context, next) => {
    const authorization = context.req.header("Authorization");
    const match = authorization?.match(/^Bearer (\S+)$/i);
    const apiKey = match?.[1];

    if (!apiKey) {
      return context.json(
        {
          error: "unauthorized",
          message: "A valid bearer API key is required",
        },
        401,
      );
    }

    const hash = await hashApiKey(apiKey);
    const project = await dependencies.findProjectByApiKeyHash(hash);

    if (!project) {
      return context.json(
        {
          error: "unauthorized",
          message: "A valid bearer API key is required",
        },
        401,
      );
    }

    // A rate-limited request still counts as the key being in use.
    void dependencies.recordApiKeyUse?.(hash);

    const bucket = Math.floor(Date.now() / (windowSeconds * 1_000));
    const count = await dependencies.incrementRateLimit(
      `rate-limit:${project.id}:${bucket}`,
      windowSeconds,
    );

    if (count > project.rateLimit) {
      context.header("Retry-After", String(windowSeconds));
      return context.json(
        {
          error: "rate_limit_exceeded",
          message: "Project rate limit exceeded",
        },
        429,
      );
    }

    context.set("project", project);
    await next();
  });
}
