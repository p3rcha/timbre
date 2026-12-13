import * as Sentry from "@sentry/bun";

/**
 * Where an unexpected failure goes besides the log: Sentry, when
 * `SENTRY_DSN` is configured, and nowhere otherwise.
 *
 * ## What it is careful about
 *
 * What leaves the process. The engine holds taxpayers' signing certificates,
 * Hacienda credentials and every invoice's parties and amounts, and Sentry's
 * defaults collect request bodies, headers, cookies and user fields. Every
 * one of those collections is switched off, and `beforeSend` strips the
 * request, the user and the breadcrumbs from each event as well, so a
 * default a future SDK version adds cannot quietly start sending them.
 *
 * An error's own message is the other leak. A Drizzle query failure ends
 * with the query's `params:`, which for `electronic_invoices` is the whole
 * frozen invoice: receptor name, identification, email, every line. This
 * repository's own test output showed exactly that. `sanitizeErrorMessage`
 * cuts every message there.
 *
 * Callers pass identifiers (an invoice id, a job id), never payloads.
 *
 * ## No default integrations
 *
 * `Sentry.init` installs integrations that wrap `Bun.serve`, the global
 * `fetch`, `console` and the process's crash handlers. None of them runs
 * without a DSN, so nothing in the test suite noticed, and the first
 * production deploy with a DSN broke the API behind its
 * proxy. This reporter only ever sends what it is explicitly handed, so it
 * starts from `initWithoutDefaultIntegrations` and adds back `linkedErrors`
 * alone (an error's `cause` chain), which reads errors and patches nothing.
 * `error-reporter.isolation.test.ts` turns it on with a DSN and requires every
 * one of those globals to be untouched.
 *
 * ## No DSN, no reporting
 *
 * Without `SENTRY_DSN` every method is a no-op, so local runs, tests and CI
 * never send anything anywhere.
 */

export type ReportContext = Record<string, unknown>;

export interface ErrorReporter {
  /** An exception, with its stack. */
  exception(error: unknown, context?: ReportContext): void;
  /** Something worth an operator's look that was handled, not thrown. */
  message(
    message: string,
    context?: ReportContext,
    level?: "error" | "warning",
  ): void;
  /** Waits for queued events, so a shutdown does not drop the last error. */
  flush(): Promise<void>;
}

export const noopErrorReporter: ErrorReporter = {
  exception: () => {},
  message: () => {},
  flush: async () => {},
};

const MAX_MESSAGE_LENGTH = 1000;

/** Drops a query's bound values from an error message, and bounds its length. */
export function sanitizeErrorMessage(message: string): string {
  const paramsAt = message.search(/\bparams:/);
  const kept =
    paramsAt === -1 ? message : message.slice(0, paramsAt).trimEnd();
  return kept.length > MAX_MESSAGE_LENGTH
    ? `${kept.slice(0, MAX_MESSAGE_LENGTH)}…`
    : kept;
}

/** The `beforeSend` scrub, exported so its test does not need a live DSN. */
export function scrubEvent<T extends Sentry.ErrorEvent>(event: T): T {
  delete event.request;
  delete event.user;
  event.breadcrumbs = [];
  if (event.message) {
    event.message = sanitizeErrorMessage(event.message);
  }
  for (const value of event.exception?.values ?? []) {
    if (value.value) {
      value.value = sanitizeErrorMessage(value.value);
    }
  }
  return event;
}

export function createErrorReporter(options: {
  dsn: string | undefined;
  environment: string;
  service: string;
}): ErrorReporter {
  if (!options.dsn) {
    return noopErrorReporter;
  }

  Sentry.initWithoutDefaultIntegrations({
    dsn: options.dsn,
    integrations: [Sentry.linkedErrorsIntegration()],
    environment: options.environment,
    initialScope: { tags: { service: options.service } },
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
    },
    beforeSend: (event) => scrubEvent(event),
  });

  return {
    exception(error, context) {
      Sentry.captureException(error, { extra: context ?? {} });
    },
    message(message, context, level = "error") {
      Sentry.captureMessage(sanitizeErrorMessage(message), {
        level,
        extra: context ?? {},
      });
    },
    async flush() {
      await Sentry.flush(2000);
    },
  };
}
