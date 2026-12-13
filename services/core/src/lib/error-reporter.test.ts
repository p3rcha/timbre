import { expect, test } from "bun:test";
import type { ErrorEvent } from "@sentry/bun";
import {
  createErrorReporter,
  noopErrorReporter,
  sanitizeErrorMessage,
  scrubEvent,
} from "./error-reporter";

/**
 * What reaches Sentry is what `scrubEvent` leaves, so it is tested directly,
 * without a DSN. The failure message below is the shape this repository's
 * own integration test printed: a Drizzle insert into `electronic_invoices`
 * whose `params:` carried the receptor's name, identification and email.
 */

const INVOICE_INSERT_FAILURE =
  'Failed query: insert into "electronic_invoices" ("id", "input_snapshot") values (default, $1)\n' +
  'params: {"receptor":{"nombre":"Comercializadora El Sol SA","identificacion":{"numero":"3101987654"},"correoElectronico":"pagos@elsol.cr"}}' +
  ' | duplicate key value violates unique constraint "electronic_invoices_clave_unique"';

test("a query failure keeps the SQL and loses the invoice it carried", () => {
  const sanitized = sanitizeErrorMessage(INVOICE_INSERT_FAILURE);
  expect(sanitized).toBe(
    'Failed query: insert into "electronic_invoices" ("id", "input_snapshot") values (default, $1)',
  );
  for (const leaked of ["El Sol", "3101987654", "pagos@elsol.cr"]) {
    expect(sanitized).not.toContain(leaked);
  }
});

test("an event leaves without its request, user or breadcrumbs", () => {
  const event = scrubEvent({
    type: undefined,
    request: {
      url: "https://timbre-core.internal:3000/core/v1/issuers",
      data: { certificatePassword: "not-for-sentry" },
      headers: { authorization: "Bearer tk_live_secret" },
    },
    user: { id: "account-1" },
    breadcrumbs: [{ message: "POST /core/v1/issuers" }],
    exception: { values: [{ type: "Error", value: INVOICE_INSERT_FAILURE }] },
  } as ErrorEvent);

  expect(event.request).toBeUndefined();
  expect(event.user).toBeUndefined();
  expect(event.breadcrumbs).toEqual([]);
  const serialized = JSON.stringify(event);
  for (const leaked of ["not-for-sentry", "tk_live_secret", "pagos@elsol.cr"]) {
    expect(serialized).not.toContain(leaked);
  }
});

test("without a DSN nothing is initialised and nothing is sent", () => {
  expect(
    createErrorReporter({
      dsn: undefined,
      environment: "test",
      service: "timbre-core-api",
    }),
  ).toBe(noopErrorReporter);
});
