import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import { CatalogUnavailableError, type CabysVersionRef } from "../cabys/store";
import type { CabysFact } from "../cabys/types";
import { toCostaRicaDateString } from "../lib/costa-rica-time";
import type { AuthEnvironment } from "../middleware/auth";
import { apiErrorSchema, validationApiErrorSchema } from "../types";

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Whether an `ISO_DATE`-shaped string names a real calendar date. The regex
 * alone accepts `2026-13-45`; Postgres would then throw on the date cast
 * inside the store, and the route's error handler turns that into a 503 --
 * indistinguishable from a genuine catalog outage. Validating here turns a
 * caller's typo back into the 400 it actually is.
 */
function isRealCalendarDate(value: string): boolean {
  const [year, month, day] = value.split("-").map(Number) as [
    number,
    number,
    number,
  ];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

const cabysFactSchema = z
  .strictObject({
    code: z.string().length(13),
    description: z.string(),
    rate: z.string().openapi({
      description:
        "The catalog's IVA rate as a percentage decimal string. NOT a CodigoTarifaIVA -- mapping a rate to a tariff code needs context this catalog does not carry.",
      example: "13.00",
    }),
    isService: z.boolean().openapi({
      description: "Derived from the first digit: 0-4 merchandise, 5-9 service.",
    }),
    status: z.string().openapi({
      description:
        "Hacienda's `estado`, verbatim. Semantics are unestablished; do not branch on it.",
    }),
    catalogVersionId: z.string().uuid(),
  })
  .openapi("CabysFact");

const searchCabysResponseSchema = z
  .strictObject({
    catalogVersion: z
      .strictObject({
        id: z.string().uuid(),
        effectiveFrom: z.string(),
      })
      .openapi("CabysCatalogVersionRef"),
    results: z.array(cabysFactSchema),
  })
  .openapi("SearchCabysResponse");

const searchCabysRoute = createRoute({
  method: "get",
  path: "/cabys",
  tags: ["Catalogs"],
  summary: "Search the CAByS catalog as of a date",
  description:
    "A numeric query matches a code prefix; anything else matches the description. Results come from the catalog version in force on `asOf`, which defaults to today in Costa Rica time (UTC-6, no DST) -- the same convention `FechaEmision` uses.",
  security: [{ BearerAuth: [] }],
  request: {
    query: z.object({
      q: z.string().min(2).openapi({ example: "arroz" }),
      asOf: z
        .string()
        .regex(ISO_DATE)
        .refine(isRealCalendarDate, {
          message: "asOf must be a real calendar date",
        })
        .optional()
        .openapi({ example: "2026-06-01" }),
      limit: z.coerce.number().int().min(1).max(MAX_LIMIT).optional(),
    }),
  },
  responses: {
    200: {
      description: "Matching catalog entries and the version they came from.",
      content: { "application/json": { schema: searchCabysResponseSchema } },
    },
    400: {
      description: "The query parameters are invalid.",
      content: { "application/json": { schema: validationApiErrorSchema } },
    },
    401: {
      description: "Bearer authentication failed.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
    503: {
      description: "No catalog version is effective on the requested date.",
      content: { "application/json": { schema: apiErrorSchema } },
    },
  },
});

export interface CatalogRouteDependencies {
  searchCabys(query: string, asOf: string, limit: number): Promise<CabysFact[]>;
  resolveCabysVersion(asOf: string): Promise<CabysVersionRef>;
  /**
   * The current instant, injectable so a test can control what "today"
   * resolves to. Defaults to the real clock. Matches the
   * `dependencies.now ?? (() => new Date())` convention already used by
   * `invoices/service.ts`.
   */
  now?(): Date;
}

export function createCatalogRoutes(
  dependencies: CatalogRouteDependencies,
): OpenAPIHono<AuthEnvironment> {
  const routes = new OpenAPIHono<AuthEnvironment>();
  const now = dependencies.now ?? (() => new Date());

  routes.openapi(searchCabysRoute, async (context) => {
    const { q, asOf, limit } = context.req.valid("query");
    // Costa Rica is UTC-6 with no DST: from 18:00 to 23:59 local, the UTC
    // calendar date has already rolled to tomorrow. Defaulting to UTC-today
    // would hand a caller in that window next version's catalog -- see
    // `toCostaRicaXsdDateTime`, the same convention `FechaEmision` uses, so a
    // search and an invoice issued in the same minute can never disagree
    // about which catalog version is in force.
    const effectiveAsOf = asOf ?? toCostaRicaDateString(now());

    try {
      // Resolve the version first: an unavailable catalog must read as an
      // outage, never as "no matches". Those mean opposite things to a caller
      // deciding whether a CAByS code is valid.
      const catalogVersion = await dependencies.resolveCabysVersion(effectiveAsOf);
      const results = await dependencies.searchCabys(
        q,
        effectiveAsOf,
        limit ?? DEFAULT_LIMIT,
      );
      return context.json({ catalogVersion, results }, 200);
    } catch (error) {
      if (error instanceof CatalogUnavailableError) {
        return context.json(
          { error: error.code, message: error.message },
          503,
        );
      }
      throw error;
    }
  });

  return routes;
}
