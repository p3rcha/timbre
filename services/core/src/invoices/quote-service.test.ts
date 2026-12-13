import { describe, expect, test } from "bun:test";
import { ZodError } from "zod";

import { CatalogUnavailableError } from "../cabys/store";
import type { CabysFact } from "../cabys/types";
import { ExpectedTotalMismatchError } from "../fiscal/v4.4/calculator";
import { CallerSuppliedTaxError } from "../fiscal/v4.4/invoice-schema";
import { RegimeUnsupportedError } from "../fiscal/v4.4/tax/derive";
import { TariffAmbiguousError } from "../fiscal/v4.4/tax/tariff-table";
import type { IssuerTaxProfile } from "../fiscal/v4.4/tax/types";
import {
  ExonerationAuthorizationFormatError,
  ExonerationHttpTimeoutError,
  type ExonerationGrant,
} from "../hacienda/exoneration-client";
import type { InvoiceRepository } from "./service";
import {
  CabysUnknownError,
  ExonerationCabysNotCoveredError,
  ExonerationExpiredError,
  ExonerationNotFoundError,
  ExonerationUnavailableError,
  IssuerNotFoundError,
  createQuoteService,
  type QuoteRequest,
  type QuoteServiceDependencies,
} from "./quote-service";

/**
 * The quote service, exercised with an injected fake catalog and a fixed
 * clock. Nothing here touches Postgres: a quote is a pure read of the catalog
 * plus arithmetic, so a database would only slow the suite down and hide the
 * dependency the endpoint actually has.
 */

const PROJECT_ID = "33333333-3333-4333-8333-333333333333";
const ISSUER_ID = "22222222-2222-4222-8222-222222222222";
const CATALOG_VERSION = "11111111-1111-4111-8111-111111111111";

/** 2026-06-01T04:00 UTC is still 2026-05-31 in Costa Rica (UTC-6, no DST). */
const NOW = new Date("2026-06-01T04:00:00Z");
const COSTA_RICA_TODAY = "2026-05-31";

const HARINA: CabysFact = {
  code: "2312000000300",
  description: "Harina de arroz",
  rate: "13.00",
  isService: false,
  status: "",
  catalogVersionId: CATALOG_VERSION,
};

const CONSULTORIA: CabysFact = {
  code: "8311000000000",
  description: "Servicios de consultoria",
  rate: "13.00",
  isService: true,
  status: "",
  catalogVersionId: CATALOG_VERSION,
};

/** A 100% grant covering the harina line, in force through 2026. */
const GRANT: ExonerationGrant = {
  authorizationNumber: "AL-12345678-90",
  tipoDocumentoEX1: "03",
  nombreInstitucion: "03",
  fechaEmisionEX: "2026-01-15T00:00:00-06:00",
  validFrom: "2026-01-15",
  validUntil: "2026-12-31",
  percentage: "100.00",
  coveredCabys: [HARINA.code],
};

interface LookupCall {
  code: string;
  asOf: string;
}

interface Harness {
  dependencies: QuoteServiceDependencies;
  lookups: LookupCall[];
  /** Every authorization number the exoneration client was asked about. */
  exonerationLookups: string[];
}

function harness(
  overrides: {
    facts?: Record<string, CabysFact>;
    regime?: IssuerTaxProfile["regime"];
    lookup?: (code: string, asOf: string) => Promise<CabysFact | null>;
    loadIssuerTaxProfile?: QuoteServiceDependencies["loadIssuerTaxProfile"];
    /** The grant Hacienda answers with; `null` is its 404. */
    grant?: ExonerationGrant | null;
    /** Overrides `grant` entirely, for the failure paths. */
    exonerationLookup?: (
      authorizationNumber: string,
    ) => Promise<ExonerationGrant | null>;
  } = {},
): Harness {
  const facts = overrides.facts ?? {
    [HARINA.code]: HARINA,
    [CONSULTORIA.code]: CONSULTORIA,
  };
  const lookups: LookupCall[] = [];
  const exonerationLookups: string[] = [];

  return {
    lookups,
    exonerationLookups,
    dependencies: {
      cabysStore: {
        async lookup(code, asOf) {
          lookups.push({ code, asOf });
          if (overrides.lookup) {
            return overrides.lookup(code, asOf);
          }
          return facts[code] ?? null;
        },
      },
      loadIssuerTaxProfile:
        overrides.loadIssuerTaxProfile ??
        (async () => ({ regime: overrides.regime ?? "normal" })),
      exonerationClient: {
        async lookup(authorizationNumber) {
          exonerationLookups.push(authorizationNumber);
          if (overrides.exonerationLookup) {
            return overrides.exonerationLookup(authorizationNumber);
          }
          return overrides.grant ?? null;
        },
      },
      now: () => NOW,
    },
  };
}

function goodsLine(overrides: Record<string, unknown> = {}) {
  return {
    lineNumber: 1,
    cabys: HARINA.code,
    detail: "Harina de arroz",
    quantity: "2",
    unitOfMeasure: "Unid",
    unitPrice: "5000",
    ...overrides,
  } as QuoteRequest["lines"][number];
}

describe("createQuoteService", () => {
  test("prices a single 13% goods line end to end", async () => {
    const { dependencies } = harness();
    const service = createQuoteService(dependencies);

    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [goodsLine()],
    });

    expect(result.resumen.totalComprobante).toBe("11300.00000");
    expect(result.resumen.totalMercanciasGravadas).toBe("10000.00000");
    expect(result.provenance).toHaveLength(1);
    expect(result.provenance[0]!.rule).toBe("R-RATE-13");
    expect(result.provenance[0]!.scope).toBe("line[1]");
    expect(result.catalogVersion).toBe(CATALOG_VERSION);
    // The derived tax has to survive into the line the calculator returned,
    // not just into the provenance.
    expect(result.lines[0]!.impuesto[0]).toMatchObject({
      codigo: "01",
      codigoTarifaIVA: "08",
      monto: "1300.00000",
    });
    expect(result.lines[0]!.kind).toBe("mercancia");
  });

  test("splits services and goods from the catalog", async () => {
    const { dependencies } = harness();
    const service = createQuoteService(dependencies);

    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [
        goodsLine(),
        goodsLine({
          lineNumber: 2,
          cabys: CONSULTORIA.code,
          detail: "Consultoria contable",
          quantity: "3",
          unitPrice: "1000",
        }),
      ],
    });

    // The caller sent no classification hint at all: the split comes from the
    // catalog's `isService`, which is the whole point of deriving it.
    expect(result.resumen.totalMercanciasGravadas).toBe("10000.00000");
    expect(result.resumen.totalServGravados).toBe("3000.00000");
    expect(result.lines.map((line) => line.kind)).toEqual([
      "mercancia",
      "servicio",
    ]);
    expect(result.resumen.totalComprobante).toBe("14690.00000");
  });

  test("applies discounts before tax", async () => {
    const { dependencies } = harness();
    const service = createQuoteService(dependencies);

    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [goodsLine({ discounts: [{ amount: "500", code: "01" }] })],
    });

    // 2 x 5000 - 500 = 9500 taxable base, so 13% is 1235, not 1300.
    expect(result.lines[0]!.subTotal).toBe("9500.00000");
    expect(result.lines[0]!.impuesto[0]!.monto).toBe("1235.00000");
    expect(result.resumen.totalDescuentos).toBe("500.00000");
    expect(result.resumen.totalComprobante).toBe("10735.00000");
  });

  // The seam between derivation and calculation is guarded by the
  // calculator's IVA_MONTO_MISMATCH invariant, which compares the derived
  // tax against `baseImponible × tarifa` at FULL precision. This line's
  // subtotal (1.932 x 83.12022 = 160.58826504) has more decimals than money
  // carries, and is picked so the two orders of rounding disagree: rounding
  // the base to five digits before applying 13% gives 20.87648, while the
  // calculator's own order gives 20.87647. Derivation must therefore be fed
  // the unrounded subtotal, or this lawful line would be rejected as an
  // internal invariant failure.
  test("derives tax from the unrounded subtotal, as the calculator does", async () => {
    const { dependencies } = harness();
    const service = createQuoteService(dependencies);

    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [goodsLine({ quantity: "1.932", unitPrice: "83.12022" })],
    });

    expect(result.lines[0]!.impuesto[0]!.monto).toBe("20.87647");
    expect(result.resumen.totalComprobante).toBe("181.46474");
  });

  test("refuses an unknown CAByS code with cabys_unknown", async () => {
    const { dependencies } = harness({ facts: {} });
    const service = createQuoteService(dependencies);

    const failure = service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [goodsLine()],
    });

    await expect(failure).rejects.toBeInstanceOf(CabysUnknownError);
    await expect(failure).rejects.toMatchObject({
      code: "cabys_unknown",
      cabys: HARINA.code,
    });
  });

  test("refuses when no catalog version covers the date", async () => {
    const { dependencies } = harness({
      lookup: async (_code, asOf) => {
        throw new CatalogUnavailableError(asOf);
      },
    });
    const service = createQuoteService(dependencies);

    // An outage is NOT "the code does not exist": the two mean opposite
    // things to a caller deciding whether a CAByS code is valid, so the
    // catalog error has to travel out intact rather than becoming a refusal.
    await expect(
      service.quote(PROJECT_ID, {
        issuerId: ISSUER_ID,
        issueDate: "2019-01-01",
        lines: [goodsLine()],
      }),
    ).rejects.toBeInstanceOf(CatalogUnavailableError);
  });

  test("refuses a rate no tariff rule models", async () => {
    const { dependencies } = harness({
      facts: { [HARINA.code]: { ...HARINA, rate: "7.00" } },
    });
    const service = createQuoteService(dependencies);

    const failure = service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [goodsLine()],
    });

    await expect(failure).rejects.toBeInstanceOf(TariffAmbiguousError);
    await expect(failure).rejects.toMatchObject({
      code: "tariff_ambiguous",
      rate: "7.00",
    });
  });

  test("refuses a zona_franca issuer rather than guessing", async () => {
    const { dependencies } = harness({ regime: "zona_franca" });
    const service = createQuoteService(dependencies);

    const failure = service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [goodsLine()],
    });

    await expect(failure).rejects.toBeInstanceOf(RegimeUnsupportedError);
    await expect(failure).rejects.toMatchObject({ code: "regime_unsupported" });
  });

  test("charges no IVA for a simplificado issuer and records the override", async () => {
    const { dependencies } = harness({ regime: "simplificado" });
    const service = createQuoteService(dependencies);

    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [goodsLine()],
    });

    expect(result.lines[0]!.impuesto[0]!.monto).toBe("0.00000");
    expect(result.resumen.totalComprobante).toBe("10000.00000");
    expect(result.provenance[0]!.overrides).toEqual([
      {
        rule: "R-REGIME-SIMPLIFICADO",
        detail: "issuer is in the simplified regime and charges no IVA",
      },
    ]);
  });

  test("resolves the catalog as of the supplied issueDate, not today", async () => {
    const { dependencies, lookups } = harness();
    const service = createQuoteService(dependencies);

    await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      issueDate: "2026-03-15",
      lines: [goodsLine()],
    });

    expect(lookups).toEqual([{ code: HARINA.code, asOf: "2026-03-15" }]);
  });

  test("defaults asOf to the Costa Rica date, never UTC today", async () => {
    const { dependencies, lookups } = harness();
    const service = createQuoteService(dependencies);

    await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [goodsLine()],
    });

    // Costa Rica is UTC-6 with no DST, so for six hours of every day the UTC
    // calendar date is already tomorrow. Quoting against tomorrow's catalog
    // on the day a new version takes effect prices the sale wrong.
    expect(lookups).toEqual([{ code: HARINA.code, asOf: COSTA_RICA_TODAY }]);
  });

  test("creates no invoice and consumes no consecutive", async () => {
    const { dependencies } = harness();

    // A full persistence surface is handed to the service alongside its real
    // dependencies, wired so that merely READING the property fails. A quote
    // must never insert a row, allocate a clave, consume a consecutive or
    // append an event; if a future change reaches for persistence here, it
    // trips on this before it can burn a fiscal number.
    const touched: string[] = [];
    const withRepository = new Proxy(
      { ...dependencies, repository: {} as InvoiceRepository },
      {
        get(target, property, receiver) {
          if (property === "repository") {
            touched.push(String(property));
            throw new Error(
              "the quote path must not reach for the invoice repository",
            );
          }
          return Reflect.get(target, property, receiver);
        },
      },
    ) as QuoteServiceDependencies;

    const service = createQuoteService(withRepository);
    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [goodsLine()],
    });

    expect(result.resumen.totalComprobante).toBe("11300.00000");
    expect(touched).toEqual([]);
    // And the result carries nothing that only a fiscal document can have.
    expect(result).not.toHaveProperty("clave");
    expect(result).not.toHaveProperty("numeroConsecutivo");
    expect(result).not.toHaveProperty("id");
  });

  test("rejects a line sent with the old Spanish contract", async () => {
    const { dependencies } = harness();
    const service = createQuoteService(dependencies);

    // The XSD-shaped names simply do not exist on `saleLineSchema`, so
    // `.strictObject()` refuses them...
    await expect(
      service.quote(PROJECT_ID, {
        issuerId: ISSUER_ID,
        lines: [
          {
            numeroLinea: 1,
            codigoCABYS: HARINA.code,
            detalle: "Harina de arroz",
            cantidad: "2",
            unidadMedida: "Unid",
            precioUnitario: "5000",
          },
        ] as unknown as QuoteRequest["lines"],
      }),
      // Named, because a bare `.rejects.toThrow()` is satisfied by a
      // TypeError from a refactor that broke the service outright -- the
      // assertion has to prove the SCHEMA did the refusing.
    ).rejects.toBeInstanceOf(ZodError);

    // ...and a field Timbre now derives gets the named error instead of
    // zod's opaque "unrecognized key", so the cutover explains itself.
    const failure = service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [
        goodsLine({
          esServicio: false,
          impuesto: [{ codigo: "01", codigoTarifaIVA: "08", tarifa: "13.00", monto: "1300" }],
        }),
      ],
    });
    await expect(failure).rejects.toBeInstanceOf(CallerSuppliedTaxError);
    await expect(failure).rejects.toMatchObject({
      code: "tax_supplied_by_caller",
    });
  });

  test("refuses two lines that claim the same lineNumber", async () => {
    const { dependencies } = harness();
    const service = createQuoteService(dependencies);

    let thrown: unknown;
    try {
      await service.quote(PROJECT_ID, {
        issuerId: ISSUER_ID,
        lines: [goodsLine(), goodsLine({ detail: "Harina de arroz (again)" })],
      });
    } catch (error) {
      thrown = error;
    }

    // A quote that priced this cleanly would be an answer about a document
    // that can never be issued: `numeroLinea` is the primary key of a
    // document's lines, and the invoice path's
    // `electronic_invoice_lines_invoice_linea_unique` would reject it. The
    // quote envelope shares the rule (`saleLinesSchema`) precisely so the two
    // cannot disagree about which payloads exist.
    expect(thrown).toBeInstanceOf(ZodError);
    expect((thrown as ZodError).issues[0]!.path).toEqual([
      "lines",
      1,
      "lineNumber",
    ]);
  });

  test("refuses an issuer that does not belong to the project", async () => {
    const { dependencies } = harness({ loadIssuerTaxProfile: async () => null });
    const service = createQuoteService(dependencies);

    await expect(
      service.quote(PROJECT_ID, {
        issuerId: ISSUER_ID,
        lines: [goodsLine()],
      }),
    ).rejects.toBeInstanceOf(IssuerNotFoundError);
  });

  test("reconciles expectedTotal against the derived total", async () => {
    const { dependencies } = harness();
    const service = createQuoteService(dependencies);

    const agreed = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      expectedTotal: "11300",
      lines: [goodsLine()],
    });
    expect(agreed.resumen.totalComprobante).toBe("11300.00000");

    await expect(
      service.quote(PROJECT_ID, {
        issuerId: ISSUER_ID,
        expectedTotal: "10000",
        lines: [goodsLine()],
      }),
    ).rejects.toBeInstanceOf(ExpectedTotalMismatchError);
  });

  test("adds otherCharges to the quoted total verbatim", async () => {
    const { dependencies } = harness();
    const service = createQuoteService(dependencies);

    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [goodsLine()],
      otherCharges: [
        {
          tipoDocumentoOC: "06",
          detalle: "Servicio de transporte",
          montoCargo: "1000",
        },
      ],
    });

    expect(result.resumen.totalOtrosCargos).toBe("1000.00000");
    expect(result.resumen.totalComprobante).toBe("12300.00000");
  });

  test("subtracts ivaReturned from the quoted total", async () => {
    const { dependencies } = harness();
    const service = createQuoteService(dependencies);

    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [goodsLine()],
      ivaReturned: "200.00000",
    });

    // 2 x 5000 = 10000 taxable, 13% = 1300, less 200 returned to the buyer:
    // 10000 + 1300 - 200 = 11100.
    expect(result.resumen.totalComprobante).toBe("11100.00000");
    // Declared, not merely netted off: it is a resumen field of its own.
    expect(result.resumen.totalIVADevuelto).toBe("200.00000");
    // And it is inert to derivation -- no bucket, line or tax amount moves.
    expect(result.resumen.totalMercanciasGravadas).toBe("10000.00000");
    expect(result.resumen.totalImpuesto).toBe("1300.00000");
    expect(result.lines[0]!.impuesto[0]!.monto).toBe("1300.00000");
  });

  test("quotes in the requested currency without changing any amount", async () => {
    const { dependencies } = harness();
    const service = createQuoteService(dependencies);

    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      currency: { code: "USD", exchangeRate: "512.50000" },
      lines: [goodsLine()],
    });

    expect(result.resumen.codigoTipoMoneda).toEqual({
      codigoMoneda: "USD",
      tipoCambio: "512.50000",
    });
    // Every amount stays in the invoice currency; the exchange rate is
    // reported, never applied.
    expect(result.resumen.totalComprobante).toBe("11300.00000");
  });

  // -------------------------------------------------------------------------
  // Receiver exonerations
  // -------------------------------------------------------------------------

  test("never consults Hacienda when no authorization is claimed", async () => {
    const { dependencies, exonerationLookups } = harness();
    const service = createQuoteService(dependencies);

    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      lines: [goodsLine()],
    });

    // The common case must not pay for a network round trip, and -- more to
    // the point -- an outage at `/fe/ex` must not be able to refuse a quote
    // that never claimed an exoneration.
    expect(exonerationLookups).toEqual([]);
    expect(result.resumen.totalComprobante).toBe("11300.00000");
  });

  test("exonerates a covered line and routes it into the exonerated bucket", async () => {
    const { dependencies } = harness({ grant: GRANT });
    const service = createQuoteService(dependencies);

    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      exoneration: { authorizationNumber: GRANT.authorizationNumber },
      lines: [goodsLine()],
    });

    // The gross tax is still on the line -- the relief is expressed as
    // montoExoneracion, and the calculator nets the two.
    expect(result.lines[0]!.impuesto[0]).toMatchObject({
      monto: "1300.00000",
      montoExoneracion: "1300.00000",
      montoNeto: "0.00000",
    });
    expect(result.lines[0]!.impuestoNeto).toBe("0.00000");
    expect(result.lines[0]!.status).toBe("exonerado");
    expect(result.resumen.totalMercExonerada).toBe("10000.00000");
    expect(result.resumen.totalMercanciasGravadas).toBe("0.00000");
    expect(result.resumen.totalComprobante).toBe("10000.00000");
    expect(result.provenance[0]!.overrides.map((o) => o.rule)).toEqual([
      "R-EXONERATION",
    ]);
  });

  test("resolves the authorization once for a multi-line quote, not per line", async () => {
    const { dependencies, exonerationLookups } = harness({ grant: GRANT });
    const service = createQuoteService(dependencies);

    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      exoneration: { authorizationNumber: GRANT.authorizationNumber },
      lines: [
        goodsLine(),
        goodsLine({
          lineNumber: 2,
          cabys: CONSULTORIA.code,
          detail: "Consultoria contable",
          quantity: "3",
          unitPrice: "1000",
        }),
      ],
    });

    // One authorization, one question. Asking per line would multiply
    // Hacienda traffic by the line count for an answer that cannot differ.
    expect(exonerationLookups).toEqual([GRANT.authorizationNumber]);

    // And coverage is per-code: the consultoria line is NOT in the grant, so
    // it stays fully taxed alongside the exonerated harina line.
    expect(result.lines[0]!.impuestoNeto).toBe("0.00000");
    expect(result.lines[1]!.impuestoNeto).toBe("390.00000");
    expect(result.resumen.totalMercExonerada).toBe("10000.00000");
    expect(result.resumen.totalServGravados).toBe("3000.00000");
    expect(result.resumen.totalComprobante).toBe("13390.00000");
    expect(result.provenance[1]!.overrides).toEqual([]);
  });

  test("refuses an authorization Hacienda has never heard of", async () => {
    // The client resolves to `null` only for a definitive 404. Charging this
    // buyer the full rate would be answering an unverified claim with a
    // plausible-looking number, so the document is refused instead.
    const { dependencies } = harness({ grant: null });
    const service = createQuoteService(dependencies);

    const failure = service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      exoneration: { authorizationNumber: "AL-00000000-00" },
      lines: [goodsLine()],
    });

    await expect(failure).rejects.toBeInstanceOf(ExonerationNotFoundError);
    await expect(failure).rejects.toMatchObject({
      code: "exoneration_not_found",
    });
    // The number is the buyer's tax affairs: it must not ride out in a message
    // that will be logged.
    await expect(failure).rejects.not.toMatchObject({
      message: expect.stringContaining("AL-00000000-00"),
    });
  });

  test("refuses an authorization that is not in force on the quoted date", async () => {
    const { dependencies } = harness({
      grant: { ...GRANT, validFrom: "2025-01-01", validUntil: "2026-03-31" },
    });
    const service = createQuoteService(dependencies);

    const failure = service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      exoneration: { authorizationNumber: GRANT.authorizationNumber },
      lines: [goodsLine()],
    });

    await expect(failure).rejects.toBeInstanceOf(ExonerationExpiredError);
    await expect(failure).rejects.toMatchObject({
      code: "exoneration_expired",
      asOf: COSTA_RICA_TODAY,
    });
  });

  test("judges validity at the document's date, not at today", async () => {
    const { dependencies } = harness({
      grant: { ...GRANT, validFrom: "2026-01-15", validUntil: "2026-03-31" },
    });
    const service = createQuoteService(dependencies);

    // Today (2026-05-31 in Costa Rica) is outside that window, but the sale
    // being priced is not. Re-pricing a back-dated sale has to reach the same
    // answer next year as it does today, which a clock-based check could not.
    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      issueDate: "2026-02-01",
      exoneration: { authorizationNumber: GRANT.authorizationNumber },
      lines: [goodsLine()],
    });
    expect(result.resumen.totalComprobante).toBe("10000.00000");
  });

  test("treats both ends of the validity window as inclusive", async () => {
    for (const issueDate of ["2026-01-15", "2026-12-31"]) {
      const { dependencies } = harness({ grant: GRANT });
      const service = createQuoteService(dependencies);
      const result = await service.quote(PROJECT_ID, {
        issuerId: ISSUER_ID,
        issueDate,
        exoneration: { authorizationNumber: GRANT.authorizationNumber },
        lines: [goodsLine()],
      });
      expect(result.lines[0]!.impuestoNeto).toBe("0.00000");
    }
  });

  test("compares the validity window as a calendar date, never as an instant", async () => {
    // Hacienda passes dates through verbatim, so a window can arrive as a
    // full timestamp. Costa Rica is UTC-6 with no DST: parsing this as a
    // `Date` and comparing instants would put the last valid day six hours
    // short and refuse a lawful invoice issued that afternoon.
    const { dependencies } = harness({
      grant: {
        ...GRANT,
        validFrom: "2026-01-15T00:00:00-06:00",
        validUntil: "2026-05-31T00:00:00-06:00",
      },
    });
    const service = createQuoteService(dependencies);

    const result = await service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      exoneration: { authorizationNumber: GRANT.authorizationNumber },
      lines: [goodsLine()],
    });
    expect(result.lines[0]!.impuestoNeto).toBe("0.00000");
  });

  test("refuses when the validity window is not a calendar date at all", async () => {
    // The 200 shape is unverified. A window we cannot read is the same
    // "we don't know" as an outage -- never a licence to compare it anyway.
    const { dependencies } = harness({
      grant: { ...GRANT, validUntil: "31/12/2026" },
    });
    const service = createQuoteService(dependencies);

    await expect(
      service.quote(PROJECT_ID, {
        issuerId: ISSUER_ID,
        exoneration: { authorizationNumber: GRANT.authorizationNumber },
        lines: [goodsLine()],
      }),
    ).rejects.toBeInstanceOf(ExonerationUnavailableError);
  });

  test("refuses issuance when the lookup fails rather than charging full rate", async () => {
    const { dependencies } = harness({
      exonerationLookup: async () => {
        throw new ExonerationHttpTimeoutError(5_000);
      },
    });
    const service = createQuoteService(dependencies);

    const failure = service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      exoneration: { authorizationNumber: GRANT.authorizationNumber },
      lines: [goodsLine()],
    });

    // The alternative -- treating an outage as "no exoneration" -- would
    // charge 13% to a legally exempt buyer, silently, on a real invoice.
    await expect(failure).rejects.toBeInstanceOf(ExonerationUnavailableError);
    await expect(failure).rejects.toMatchObject({
      code: "exoneration_unavailable",
    });
  });

  test("keeps a malformed authorization number a caller defect, not an outage", async () => {
    const { dependencies } = harness({
      exonerationLookup: async () => {
        throw new ExonerationAuthorizationFormatError();
      },
    });
    const service = createQuoteService(dependencies);

    // 400, not 422: the two mean opposite things to a caller deciding whether
    // to retry, and blaming Hacienda for an outage that never happened would
    // send them chasing the wrong problem.
    await expect(
      service.quote(PROJECT_ID, {
        issuerId: ISSUER_ID,
        exoneration: { authorizationNumber: "AL 123" },
        lines: [goodsLine()],
      }),
    ).rejects.toBeInstanceOf(ExonerationAuthorizationFormatError);
  });

  test("refuses an authorization that covers nothing on the document", async () => {
    const { dependencies } = harness({
      grant: { ...GRANT, coveredCabys: ["9999999999999"] },
    });
    const service = createQuoteService(dependencies);

    const failure = service.quote(PROJECT_ID, {
      issuerId: ISSUER_ID,
      exoneration: { authorizationNumber: GRANT.authorizationNumber },
      lines: [goodsLine()],
    });

    await expect(failure).rejects.toBeInstanceOf(
      ExonerationCabysNotCoveredError,
    );
    await expect(failure).rejects.toMatchObject({
      code: "exoneration_cabys_not_covered",
    });
  });
});
