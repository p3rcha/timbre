import { join } from "node:path";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import {
  Document,
  Font,
  Image,
  Page,
  Rect,
  StyleSheet,
  Svg,
  Text,
  View,
  renderToBuffer,
} from "@react-pdf/renderer";

import type { IssuerBrandingRow } from "../db/schema";
import type {
  CalculatedInvoiceSnapshot,
  CalculatedLine,
  CalculatedResumen,
} from "../fiscal/v4.4/calculator";
import type {
  ElectronicInvoiceV44Input,
  Emisor,
  Impuesto,
  LineaDetalle,
  Telefono,
  Ubicacion,
} from "../fiscal/v4.4/invoice-schema";
import type { RenderableDocumentType } from "../fiscal/v4.4/xml-generator";
import {
  formatClave,
  formatDate,
  formatMoneyForDisplay,
  formatQuantityForDisplay,
} from "./format";
import { pdfPageCount } from "./pdf-content";
import {
  CODIGO_REFERENCIA_LABELS,
  CONDICION_VENTA_LABELS,
  DESCUENTO_LABELS,
  DOCUMENT_TITLES,
  IDENTIFICACION_LABELS,
  IMPUESTO_LABELS,
  IMPUESTO_SHORT_LABELS,
  MEDIO_PAGO_LABELS,
  OTROS_CARGOS_LABELS,
  TARIFA_IVA_LABELS,
  TIPO_DOC_REFERENCIA_LABELS,
  describeCode,
  labelOnly,
} from "./labels";
import { QR_SIZE_POINTS, qrGeometry } from "./qr";

/**
 * The printable representation of an accepted electronic document.
 *
 * The signed XML is the legal document; this is a view of it. A view is only
 * trustworthy if it cannot disagree with what it is a view of, so this module
 * never performs arithmetic: every amount and quantity on the page is a
 * string taken verbatim from a frozen snapshot and passed through
 * `format.ts`, which is itself proven arithmetic-free by a token walk over
 * its source. Nothing here sums, rounds, or re-derives.
 *
 * Deciding *whether* to print a bucket is the one place a number could
 * sneak back in -- `Number(x) === 0` would be the obvious way to write it --
 * so `isZeroAmount` below tests for zero by inspecting characters instead.
 */

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/**
 * The element type `renderToBuffer` accepts. Derived from the component
 * rather than imported, because @react-pdf/renderer's ambient module
 * declares `DocumentProps` without exporting it.
 */
type PdfDocumentElement = ReactElement<ComponentProps<typeof Document>>;

/**
 * Both frozen snapshots, because the document needs both and neither alone
 * is enough. `document` is `electronic_invoices.input_snapshot`: who issued
 * it, to whom, and what each line says. `snapshot` is
 * `electronic_invoices.calculated_snapshot`: every authoritative money
 * string. This is the same pair `generateElectronicDocumentXml(type, input,
 * calculated)` takes, deliberately -- the PDF and the XML are then two
 * renderings of one frozen pair of documents, which is what makes them
 * unable to drift.
 *
 * `clave` and `numeroConsecutivo` arrive separately even though the input
 * snapshot carries them, because the invoice row's columns are the
 * authoritative fiscal identity assigned at finalization.
 */
export interface RepresentationInput {
  documentType: RenderableDocumentType;
  document: ElectronicInvoiceV44Input;
  snapshot: CalculatedInvoiceSnapshot;
  clave: string;
  numeroConsecutivo: string;
  branding: IssuerBrandingRow | null;
}

// ---------------------------------------------------------------------------
// Zero, decided by characters
// ---------------------------------------------------------------------------

/**
 * True when a stored decimal string denotes zero, whichever of its many
 * spellings the snapshot used: `"0"`, `"0.00"`, `"0.00000"`, `"-0.00000"`,
 * and an absent optional bucket all count.
 *
 * The regex asks a question about characters -- an optional sign, then only
 * the digit zero on either side of at most one decimal point -- and never
 * converts anything. `Number("0.00000") === 0` would answer the same
 * question by routing a stored decimal through a float, which is exactly the
 * conversion this module exists to avoid; having it appear here, in the one
 * predicate every resumen row consults, would be the easiest place in the
 * codebase for it to hide.
 */
export function isZeroAmount(value: string | undefined): boolean {
  if (value === undefined) return true;
  // Two conditions, both about characters: nothing but zeros around at most
  // one decimal point, AND at least one digit present. The second is what
  // keeps `""` and `"."` -- neither of which is a stored amount -- from
  // matching a pattern made entirely of optional parts and silently hiding
  // a resumen row.
  return /^-?0*(?:\.0*)?$/.test(value) && /\d/.test(value);
}

/**
 * True when an exchange rate denotes one unit -- `"1"`, `"1.00000"`. Same
 * character-level reasoning as `isZeroAmount`: a CRC document at par should
 * not print a meaningless "tipo de cambio 1,00" row, and deciding that must
 * not involve parsing the rate as a number.
 */
function isUnitRate(value: string): boolean {
  return /^0*1(?:\.0*)?$/.test(value);
}

// ---------------------------------------------------------------------------
// Fonts
// ---------------------------------------------------------------------------

const FONT_FAMILY = "IBM Plex Sans";
const FONT_DIRECTORY = join(import.meta.dir, "../../resources/fonts");

let fontsRegistered = false;

/**
 * Registers the vendored faces once per process -- which, in production, is
 * once per render: `runner.ts` draws each document in a short-lived child
 * process it then throws away (see `render-worker.ts` for why). The guard is
 * still not decoration: tests render many documents in one process, and a
 * repeated `Font.register` there would rebuild the family on every call.
 *
 * The bytes are checksum-pinned in `resources/fonts/manifest.json`, so the
 * same snapshot renders the same glyphs in three years regardless of what is
 * installed on the host -- the same discipline the XSDs get, applied to
 * typography.
 */
function registerFonts(): void {
  if (fontsRegistered) return;

  Font.register({
    family: FONT_FAMILY,
    fonts: [
      { src: join(FONT_DIRECTORY, "IBMPlexSans-Regular.ttf"), fontWeight: 400 },
      { src: join(FONT_DIRECTORY, "IBMPlexSans-SemiBold.ttf"), fontWeight: 600 },
      { src: join(FONT_DIRECTORY, "IBMPlexSans-Bold.ttf"), fontWeight: 700 },
    ],
  });

  // react-pdf hyphenates by default, which breaks Spanish product
  // descriptions at arbitrary points ("consul-toria"). A line of an invoice
  // is a legal description of what was sold; leave the words intact.
  Font.registerHyphenationCallback((word) => [word]);

  fontsRegistered = true;
}

// ---------------------------------------------------------------------------
// Layout, decided by the issuer's branding
// ---------------------------------------------------------------------------

/**
 * The page has two zones, and every choice here is about which one a fact
 * belongs in.
 *
 * The upper zone is what a buyer reads: who sold, to whom, when, what, and
 * how much. The lower one -- the fiscal band -- holds everything else the
 * signed XML says: the clave and consecutivo, economic activity codes, DGT
 * location codes, the twelve resumen buckets. Nothing is dropped.
 * MH-DGT-RES-0027-2024, art. 5, requires the representation to "mostrar el
 * contenido de los comprobantes electrónicos, de forma legible", so a fact
 * the buyer does not need is moved out of their way, never off the page.
 */
interface Layout {
  accent: string;
  /** A solid accent band across the top, or a hairline (`minimal`). */
  band: boolean;
  logoCentered: boolean;
  /** CAByS as its own column, or as a muted line under the description. */
  showLineCodes: boolean;
  qr: boolean;
  footerNote: string | null;
  paymentInstructions: string | null;
}

/**
 * Branding as layout. Every option has a default an issuer with no branding
 * row gets, and an unrecognised stored value falls back to that default
 * rather than failing a render of a document Hacienda already accepted --
 * the write path validates, this only reads.
 */
function layoutFor(branding: IssuerBrandingRow | null): Layout {
  return {
    accent: branding?.accentColor ?? DEFAULT_ACCENT,
    band: branding?.headerStyle !== "minimal",
    logoCentered: branding?.logoPosition === "center",
    showLineCodes: branding?.showLineCodes === true,
    qr: branding?.qrEnabled === true,
    footerNote: nonEmpty(branding?.footerNote),
    paymentInstructions: nonEmpty(branding?.paymentInstructions),
  };
}

function nonEmpty(value: string | null | undefined): string | null {
  return value === null || value === undefined || value.trim() === ""
    ? null
    : value;
}

// ---------------------------------------------------------------------------
// Styles
// ---------------------------------------------------------------------------

const INK = "#1B1B1B";
const MUTED = "#6B7280";
const RULE = "#E2E4E8";
const ZEBRA = "#F7F8FA";
const PANEL = "#F4F5F7";
const DEFAULT_ACCENT = "#1B1B1B";

/**
 * The line-table column widths, in percent of the content box, for the two
 * table shapes: with the CAByS column and without it. Each set must total
 * exactly 100: react-pdf does not complain about a row that adds up to 104,
 * it just lets the last column run off the edge of the paper, and the
 * covering test is the only thing that notices.
 *
 * CAByS is a 13-digit code with no space in it, so it cannot wrap and must
 * simply fit. The money columns are sized for a ten-figure colón amount,
 * which at least has grouping spaces the renderer can break at. Without the
 * code column, its width goes to the description -- the column a buyer
 * actually reads.
 */
export const TABLE_COLUMN_WIDTHS = {
  numero: 3.5,
  cabys: 11,
  detalle: 21,
  cantidad: 7,
  unidad: 6.5,
  precio: 10.5,
  descuento: 9.5,
  subtotal: 10.5,
  impuesto: 10,
  total: 10.5,
} as const;

export const TABLE_COLUMN_WIDTHS_WITHOUT_CODES = {
  numero: 3.5,
  detalle: 32,
  cantidad: 7,
  unidad: 6.5,
  precio: 10.5,
  descuento: 9.5,
  subtotal: 10.5,
  impuesto: 10,
  total: 10.5,
} as const;

/** A width as react-pdf wants it. String building, not arithmetic. */
function percent(width: number): `${number}%` {
  return `${width}%`;
}

const styles = StyleSheet.create({
  page: {
    fontFamily: FONT_FAMILY,
    fontSize: 8,
    color: INK,
    paddingTop: 28,
    paddingBottom: 52,
    paddingHorizontal: 30,
    // There is no `lineHeight` anywhere in this stylesheet, and that is a
    // finding rather than an omission. Setting one on the Page makes
    // react-pdf silently drop the absolutely-positioned `fixed` footer --
    // no error, just a page with no footer. Setting one on a Text inside a
    // flex row inflates the whole row to roughly 2.9x the font size, which
    // cost this document an entire extra page before it was tracked down.
    // The font's own metrics give sane leading; leave them alone.
  },

  band: { height: 6, marginBottom: 14, borderRadius: 2 },
  hairline: { height: 1, marginBottom: 14 },
  logoCenterRow: { alignItems: "center", marginBottom: 10 },
  header: { flexDirection: "row", justifyContent: "space-between", gap: 16 },
  headerLeft: { flexDirection: "row", gap: 12, flexGrow: 1, flexShrink: 1 },
  logo: { width: 72, height: 72, objectFit: "contain" },
  issuerName: { fontSize: 14, fontWeight: 700, marginBottom: 1 },
  issuerLegalName: { fontSize: 8, color: MUTED, marginBottom: 4 },
  issuerLine: { color: MUTED },

  titleBlock: {
    width: 200,
    flexShrink: 0,
    backgroundColor: PANEL,
    borderRadius: 4,
    padding: 10,
    borderLeftWidth: 3,
  },
  title: { fontSize: 11, fontWeight: 700, marginBottom: 6 },
  titleRow: { flexDirection: "row", justifyContent: "space-between", marginBottom: 2 },
  titleLabel: { color: MUTED },
  titleTotalLabel: { color: MUTED, marginTop: 6, fontSize: 7 },
  titleTotal: { fontSize: 15, fontWeight: 700 },

  section: { marginTop: 14 },
  sectionTitle: {
    fontSize: 7,
    fontWeight: 700,
    letterSpacing: 0.6,
    textTransform: "uppercase",
    color: MUTED,
    borderBottomWidth: 1,
    borderBottomColor: RULE,
    paddingBottom: 3,
    marginBottom: 5,
  },

  columns: { flexDirection: "row", gap: 20 },
  column: { flexGrow: 1, flexBasis: 0 },

  field: { flexDirection: "row", marginBottom: 1 },
  fieldLabel: { width: 84, color: MUTED, flexShrink: 0 },
  fieldValue: { flexGrow: 1, flexShrink: 1 },
  buyerName: { fontSize: 10, fontWeight: 600, marginBottom: 2 },

  tableHeader: {
    flexDirection: "row",
    borderBottomWidth: 1,
    borderColor: RULE,
    paddingVertical: 4,
    fontWeight: 600,
    fontSize: 6.5,
    color: MUTED,
    textTransform: "uppercase",
  },
  row: { borderBottomWidth: 0.5, borderBottomColor: RULE, paddingVertical: 4 },
  rowAlt: { backgroundColor: ZEBRA },
  cells: { flexDirection: "row", fontSize: 7.5 },
  lineCode: { fontSize: 6.5, color: MUTED, marginTop: 1 },
  // Indented to sit under the description column, i.e. past `numero` (and
  // `cabys` when it is drawn). Written out rather than added up, because
  // adding it up would be arithmetic in a module that has none; the covering
  // test checks both literals.
  note: { fontSize: 6.5, color: MUTED, marginLeft: "3.5%" },
  noteWithCodes: { fontSize: 6.5, color: MUTED, marginLeft: "14.5%" },

  cNum: { width: percent(TABLE_COLUMN_WIDTHS.numero), color: MUTED },
  cCabys: { width: percent(TABLE_COLUMN_WIDTHS.cabys) },
  cDetalle: { width: percent(TABLE_COLUMN_WIDTHS.detalle), paddingRight: 4 },
  cDetalleWide: {
    width: percent(TABLE_COLUMN_WIDTHS_WITHOUT_CODES.detalle),
    paddingRight: 4,
  },
  cCantidad: { width: percent(TABLE_COLUMN_WIDTHS.cantidad), textAlign: "right" },
  cUnidad: { width: percent(TABLE_COLUMN_WIDTHS.unidad), paddingLeft: 3 },
  cPrecio: { width: percent(TABLE_COLUMN_WIDTHS.precio), textAlign: "right" },
  cDescuento: { width: percent(TABLE_COLUMN_WIDTHS.descuento), textAlign: "right" },
  cSubtotal: { width: percent(TABLE_COLUMN_WIDTHS.subtotal), textAlign: "right" },
  cImpuesto: { width: percent(TABLE_COLUMN_WIDTHS.impuesto), textAlign: "right" },
  cTotal: {
    width: percent(TABLE_COLUMN_WIDTHS.total),
    textAlign: "right",
    fontWeight: 600,
  },

  totalsWrap: { flexDirection: "row", justifyContent: "flex-end", marginTop: 12 },
  totals: { width: "46%" },
  totalsRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 1.5 },
  totalsGrand: {
    flexDirection: "row",
    justifyContent: "space-between",
    borderTopWidth: 1.5,
    marginTop: 4,
    paddingTop: 5,
    fontSize: 12,
    fontWeight: 700,
  },

  notesBox: {
    marginTop: 14,
    padding: 8,
    backgroundColor: PANEL,
    borderRadius: 4,
  },
  notesTitle: { fontSize: 7, fontWeight: 700, color: MUTED, marginBottom: 3 },

  fiscalBand: {
    marginTop: 18,
    paddingTop: 8,
    borderTopWidth: 1,
    borderTopColor: RULE,
    flexDirection: "row",
    gap: 16,
    fontSize: 6.5,
    color: MUTED,
  },
  // `flexBasis: 0` is load-bearing: without it react-pdf sizes this column
  // from its content's minimum, every label wraps a word per line, and the
  // band runs onto a second page of one-word rows.
  fiscalText: { flexGrow: 1, flexShrink: 1, flexBasis: 0 },
  fiscalTitle: {
    fontSize: 6.5,
    fontWeight: 700,
    letterSpacing: 0.6,
    textTransform: "uppercase",
    marginBottom: 4,
  },
  fiscalColumns: { flexDirection: "row", gap: 16 },
  fiscalField: { flexDirection: "row", marginBottom: 1 },
  fiscalLabel: { width: 92, flexShrink: 0 },
  fiscalValue: { flexGrow: 1, flexShrink: 1, color: INK },
  fiscalAmountLabel: { flexGrow: 1, flexShrink: 1, paddingRight: 6 },
  fiscalAmount: { width: 72, flexShrink: 0, textAlign: "right", color: INK },
  fiscalClave: { color: INK, fontSize: 7.5, letterSpacing: 0.3, marginBottom: 4 },
  qrBlock: { width: QR_SIZE_POINTS, flexShrink: 0, alignItems: "center" },
  qrCaption: { fontSize: 5.5, marginTop: 2, textAlign: "center" },

  footer: {
    position: "absolute",
    bottom: 18,
    left: 30,
    right: 30,
    borderTopWidth: 0.5,
    borderTopColor: RULE,
    paddingTop: 5,
    fontSize: 6.5,
    color: MUTED,
  },
  footerRow: { flexDirection: "row", justifyContent: "space-between", gap: 8 },
});

// ---------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------

function Field({
  label,
  value,
}: {
  label: string;
  value: ReactNode;
}): ReactElement | null {
  if (value === undefined || value === null || value === "") return null;
  return (
    <View style={styles.field}>
      <Text style={styles.fieldLabel}>{label}</Text>
      <Text style={styles.fieldValue}>{value}</Text>
    </View>
  );
}

function FiscalField({
  label,
  value,
}: {
  label: string;
  value: string;
}): ReactElement | null {
  if (value === "") return null;
  return (
    <View style={styles.fiscalField}>
      <Text style={styles.fiscalLabel}>{label}</Text>
      <Text style={styles.fiscalValue}>{value}</Text>
    </View>
  );
}

/** A label and an amount, the amount right-aligned in a column of its own. */
function FiscalAmount({
  label,
  value,
}: {
  label: string;
  value: string;
}): ReactElement {
  return (
    <View style={styles.fiscalField}>
      <Text style={styles.fiscalAmountLabel}>{label}</Text>
      <Text style={styles.fiscalAmount}>{value}</Text>
    </View>
  );
}

function Section({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}): ReactElement {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

/** `{ tipo, numero }` as `"Cédula jurídica 3101123456"`. */
function identity(id: { tipo: string; numero: string }): string {
  const label = IDENTIFICACION_LABELS[id.tipo] ?? `Tipo ${id.tipo}`;
  return `${label} ${id.numero}`;
}

/** The DGT location codes alone: what the fiscal band prints. */
function locationCodes(ubicacion: Ubicacion | undefined): string {
  if (ubicacion === undefined) return "";
  return [
    ubicacion.provincia,
    ubicacion.canton,
    ubicacion.distrito,
    ubicacion.barrio,
  ]
    .filter((part): part is string => part !== undefined && part !== "")
    .join("-");
}

function phone(telefono: Telefono | undefined): string {
  return telefono === undefined
    ? ""
    : `(+${telefono.codigoPais}) ${telefono.numTelefono}`;
}

/**
 * The branding row's contact channels, on their own line.
 *
 * They are printed *beside* the emisor's fiscal `Telefono` and
 * `CorreoElectronico`, never instead of them: those two are in the signed
 * XML, and a representation that replaces a signed value with a
 * presentation one has started disagreeing with the document it represents.
 * A branding value identical to the fiscal one is dropped rather than
 * printed twice.
 */
function brandingContact(
  branding: IssuerBrandingRow | null,
  emisor: Emisor,
): string {
  if (branding === null) return "";
  const fiscal = new Set([phone(emisor.telefono), ...emisor.correoElectronico]);
  return [branding.contactPhone, branding.contactEmail, branding.contactWebsite]
    .filter(
      (part): part is string =>
        part !== null && part !== "" && !fiscal.has(part),
    )
    .join(" · ");
}

function Logo({ branding }: { branding: IssuerBrandingRow | null }): ReactElement | null {
  const logo = branding?.logo ?? null;
  if (logo === null) return null;
  return (
    <Image
      style={styles.logo}
      src={{
        data: Buffer.from(logo),
        // The stored content type was established from the bytes at
        // upload time, not believed from a header, so trusting it here is
        // safe. PNG and JPEG are the only accepted formats.
        format: branding?.logoContentType === "image/jpeg" ? "jpg" : "png",
      }}
    />
  );
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

function Header({
  input,
  layout,
}: {
  input: RepresentationInput;
  layout: Layout;
}): ReactElement {
  const { document: doc, branding } = input;
  const emisor = doc.emisor;
  const currency = input.snapshot.resumen.codigoTipoMoneda.codigoMoneda;

  return (
    <View>
      {/* The accent is used on rules, bands and borders only, never on
          text. An issuer may legitimately choose a pale brand colour, and a
          total nobody can read is worse than an unbranded one. */}
      <View
        style={[
          layout.band ? styles.band : styles.hairline,
          { backgroundColor: layout.accent },
        ]}
      />
      {layout.logoCentered ? (
        <View style={styles.logoCenterRow}>
          <Logo branding={branding} />
        </View>
      ) : null}

      <View style={styles.header}>
        <View style={styles.headerLeft}>
          {layout.logoCentered ? null : <Logo branding={branding} />}
          <View style={{ flexGrow: 1, flexShrink: 1 }}>
            <Text style={styles.issuerName}>
              {emisor.nombreComercial ?? emisor.nombre}
            </Text>
            {emisor.nombreComercial === undefined ? null : (
              <Text style={styles.issuerLegalName}>{emisor.nombre}</Text>
            )}
            <Text style={styles.issuerLine}>{identity(emisor.identificacion)}</Text>
            {emisor.ubicacion.otrasSenas === undefined ? null : (
              <Text style={styles.issuerLine}>{emisor.ubicacion.otrasSenas}</Text>
            )}
            <Text style={styles.issuerLine}>
              {[phone(emisor.telefono), emisor.correoElectronico.join(", ")]
                .filter((part) => part !== "")
                .join(" · ")}
            </Text>
            {brandingContact(branding, emisor) === "" ? null : (
              <Text style={styles.issuerLine}>
                {brandingContact(branding, emisor)}
              </Text>
            )}
          </View>
        </View>

        <View style={[styles.titleBlock, { borderLeftColor: layout.accent }]}>
          <Text style={styles.title}>
            {DOCUMENT_TITLES[input.documentType] ?? input.documentType}
          </Text>
          <View style={styles.titleRow}>
            <Text style={styles.titleLabel}>Fecha</Text>
            <Text>{formatDate(doc.fechaEmision)}</Text>
          </View>
          <Text style={styles.titleTotalLabel}>Total</Text>
          <Text style={styles.titleTotal}>
            {formatMoneyForDisplay(input.snapshot.resumen.totalComprobante, currency)}
          </Text>
        </View>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Buyer and terms
// ---------------------------------------------------------------------------

function BuyerAndTerms({ input }: { input: RepresentationInput }): ReactElement {
  const doc = input.document;
  const receptor = doc.receptor;
  const moneda = input.snapshot.resumen.codigoTipoMoneda;
  const showRate =
    moneda.codigoMoneda !== "CRC" || !isUnitRate(moneda.tipoCambio);

  return (
    <View style={styles.columns}>
      {/* A TE may carry no receptor at all; the block is drawn only when
          there is somebody to name. */}
      {receptor === undefined ? null : (
        <View style={styles.column}>
          <Section title="Cliente">
            <Text style={styles.buyerName}>
              {receptor.nombreComercial ?? receptor.nombre}
            </Text>
            {receptor.nombreComercial === undefined ? null : (
              <Field label="Razón social" value={receptor.nombre} />
            )}
            <Field label="Identificación" value={identity(receptor.identificacion)} />
            <Field
              label="Dirección"
              value={
                receptor.ubicacion?.otrasSenas ??
                receptor.otrasSenasExtranjero ??
                ""
              }
            />
            <Field label="Teléfono" value={phone(receptor.telefono)} />
            <Field label="Correo" value={receptor.correoElectronico ?? ""} />
          </Section>
        </View>
      )}

      <View style={styles.column}>
        <Section title="Condiciones">
          <Field
            label="Condición de venta"
            value={
              doc.condicionVentaOtros ??
              labelOnly(CONDICION_VENTA_LABELS, doc.condicionVenta)
            }
          />
          <Field
            label="Plazo de crédito"
            value={
              doc.plazoCredito === undefined ? "" : `${doc.plazoCredito} días`
            }
          />
          {(input.snapshot.resumen.medioPago ?? []).map((medio, index) => (
            <Field
              key={`medio-${String(index)}`}
              label={index === 0 ? "Medio de pago" : ""}
              value={[
                medio.medioPagoOtros ??
                  labelOnly(MEDIO_PAGO_LABELS, medio.tipoMedioPago),
                medio.totalMedioPago === undefined
                  ? ""
                  : formatMoneyForDisplay(
                      medio.totalMedioPago,
                      moneda.codigoMoneda,
                    ),
              ]
                .filter((part) => part !== "")
                .join(": ")}
            />
          ))}
          <Field label="Moneda" value={moneda.codigoMoneda} />
          {showRate ? (
            <Field
              label="Tipo de cambio"
              value={formatQuantityForDisplay(moneda.tipoCambio)}
            />
          ) : null}
        </Section>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------

/** `"IVA · Tarifa general 13%"`, or `"Selectivo de consumo 10%"` when there is no IVA tariff. */
function taxLabel(codigo: string, codigoTarifaIVA: string | undefined, tarifa: string | undefined): string {
  const name = labelOnly(IMPUESTO_SHORT_LABELS, codigo);
  if (codigoTarifaIVA !== undefined) {
    return `${name} · ${labelOnly(TARIFA_IVA_LABELS, codigoTarifaIVA)}`;
  }
  return tarifa === undefined
    ? name
    : `${name} ${formatQuantityForDisplay(tarifa)}%`;
}

/**
 * The sub-lines printed under a detail line: its discounts and their stated
 * reason, each tax with its tariff, any exoneration, and the components of a
 * surtido bundle. They live below the row rather than in columns of their
 * own because a line may carry five discounts and a thousand taxes, and a
 * table cannot widen to fit that.
 */
function lineNotes(
  detail: LineaDetalle,
  calculated: CalculatedLine,
  currency: string,
): string[] {
  const money = (value: string): string =>
    formatMoneyForDisplay(value, currency);
  const notes: string[] = [];

  for (const code of detail.codigoComercial ?? []) {
    notes.push(`Código comercial ${code.codigo}`);
  }

  for (const descuento of detail.descuento ?? []) {
    const reason =
      descuento.naturalezaDescuento ??
      descuento.codigoDescuentoOTRO ??
      DESCUENTO_LABELS[descuento.codigoDescuento] ??
      descuento.codigoDescuento;
    notes.push(`${reason}: ${money(descuento.montoDescuento)}`);
  }

  for (const component of detail.detalleSurtido?.lineaDetalleSurtido ?? []) {
    notes.push(
      `Incluye ${component.detalleSurtido} · ${component.codigoCABYSSurtido} · ${formatQuantityForDisplay(component.cantidadSurtido)} × ${money(component.precioUnitarioSurtido)}`,
    );
  }

  // `impuesto` is derived from the input's array element-by-element, so the
  // indices line up: the description comes from the input, the amounts from
  // the calculated snapshot. Falling back to the calculated entry's own
  // codes keeps a mismatched pair from printing a blank tax.
  calculated.impuesto.forEach((tax, index) => {
    const declared: Impuesto | undefined = detail.impuesto[index];
    notes.push(
      `${taxLabel(tax.codigo, tax.codigoTarifaIVA, declared?.tarifa)}: ${money(tax.monto)}`,
    );

    if (!isZeroAmount(tax.montoExoneracion)) {
      const exoneracion = declared?.exoneracion;
      const reference =
        exoneracion === undefined
          ? ""
          : ` · doc. ${exoneracion.numeroDocumento} · ${formatQuantityForDisplay(exoneracion.tarifaExonerada)}%`;
      notes.push(
        `Exoneración${reference}: ${money(tax.montoExoneracion)}`,
      );
    }
  });

  if (!isZeroAmount(calculated.impuestoAsumidoEmisorFabrica)) {
    notes.push(
      `Impuesto asumido por el emisor/fábrica: ${money(calculated.impuestoAsumidoEmisorFabrica)}`,
    );
  }

  return notes;
}

/**
 * The discount column, one amount per stored discount.
 *
 * A line may carry five. They are stacked rather than totalled because
 * totalling them would be addition, and the snapshot holds no per-line
 * discount total to read instead -- `TotalDescuentos` in the resumen is a
 * document-wide figure. Stacking is the only way to show all five without
 * inventing a sixth number.
 */
function DiscountCell({
  detail,
  currency,
}: {
  detail: LineaDetalle;
  currency: string;
}): ReactElement {
  const descuentos = detail.descuento ?? [];
  return (
    <View style={styles.cDescuento}>
      {descuentos.map((descuento, index) => (
        <Text key={`desc-${String(index)}`}>
          {formatMoneyForDisplay(descuento.montoDescuento, currency)}
        </Text>
      ))}
    </View>
  );
}

/**
 * Thrown when a calculated line has no detail line with the same
 * `NumeroLinea`. The two arrays are produced from one another by the
 * calculator, so this cannot happen against a snapshot pair that was frozen
 * together -- it can only mean the two snapshots came from different
 * documents. Refusing to draw is the only safe response: printing one line's
 * description against another line's money is a lie in exactly the form this
 * module exists to prevent, and it would look entirely plausible on the page.
 */
export class LineMismatchError extends Error {
  readonly code = "REPRESENTATION_LINE_MISMATCH";
  constructor(readonly numeroLinea: number) {
    super(
      `calculated line ${String(numeroLinea)} has no matching LineaDetalle in the input snapshot; the two frozen snapshots do not describe the same document`,
    );
    this.name = "LineMismatchError";
  }
}

function LineTable({
  input,
  layout,
}: {
  input: RepresentationInput;
  layout: Layout;
}): ReactElement {
  const currency = input.snapshot.resumen.codigoTipoMoneda.codigoMoneda;
  // Paired on NumeroLinea, never on array position. Both sides carry it, and
  // an index that silently slipped by one would print a correct-looking row
  // whose description belongs to a different line.
  const details = new Map<number, LineaDetalle>(
    (input.document.detalleServicio?.lineaDetalle ?? []).map((line) => [
      line.numeroLinea,
      line,
    ]),
  );
  const money = (value: string): string =>
    formatMoneyForDisplay(value, currency);
  const codes = layout.showLineCodes;
  let shaded = false;

  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>Detalle</Text>

      {/* `fixed` is what makes react-pdf repeat this row at the top of every
          page a long line table spills onto. */}
      <View style={styles.tableHeader} fixed>
        <Text style={styles.cNum}>#</Text>
        {codes ? <Text style={styles.cCabys}>CAByS</Text> : null}
        <Text style={codes ? styles.cDetalle : styles.cDetalleWide}>
          Descripción
        </Text>
        <Text style={styles.cCantidad}>Cant.</Text>
        <Text style={styles.cUnidad}>Unidad</Text>
        <Text style={styles.cPrecio}>P. unitario</Text>
        <Text style={styles.cDescuento}>Descuento</Text>
        <Text style={styles.cSubtotal}>Subtotal</Text>
        <Text style={styles.cImpuesto}>Impuesto</Text>
        <Text style={styles.cTotal}>Total línea</Text>
      </View>

      {input.snapshot.lines.map((calculated) => {
        const detail = details.get(calculated.numeroLinea);
        if (detail === undefined) {
          throw new LineMismatchError(calculated.numeroLinea);
        }
        const notes = lineNotes(detail, calculated, currency);
        // Zebra striping by a toggled flag rather than by `index % 2`. Row
        // parity is layout, not money -- but this module's one rule is that
        // it contains no arithmetic, and a rule with an exception carved
        // into it stops being checkable.
        shaded = !shaded;
        return (
          <View
            key={`line-${String(calculated.numeroLinea)}`}
            style={shaded ? [styles.row, styles.rowAlt] : styles.row}
            wrap={false}
          >
            <View style={styles.cells}>
              <Text style={styles.cNum}>{String(calculated.numeroLinea)}</Text>
              {codes ? (
                <Text style={styles.cCabys}>{detail.codigoCABYS}</Text>
              ) : null}
              <View style={codes ? styles.cDetalle : styles.cDetalleWide}>
                <Text>{detail.detalle}</Text>
                {/* Without its column the code is still on the page -- it
                    is in the signed XML -- just set where a buyer's eye
                    passes over it. */}
                {codes ? null : (
                  <Text style={styles.lineCode}>{`CAByS ${detail.codigoCABYS}`}</Text>
                )}
              </View>
              <Text style={styles.cCantidad}>
                {formatQuantityForDisplay(detail.cantidad)}
              </Text>
              <Text style={styles.cUnidad}>
                {detail.unidadMedidaComercial ?? detail.unidadMedida}
              </Text>
              <Text style={styles.cPrecio}>{money(detail.precioUnitario)}</Text>
              <DiscountCell detail={detail} currency={currency} />
              <Text style={styles.cSubtotal}>{money(calculated.subTotal)}</Text>
              <Text style={styles.cImpuesto}>
                {money(calculated.impuestoNeto)}
              </Text>
              <Text style={styles.cTotal}>
                {money(calculated.montoTotalLinea)}
              </Text>
            </View>
            {notes.map((note, noteIndex) => (
              <Text
                key={`note-${String(noteIndex)}`}
                style={codes ? styles.noteWithCodes : styles.note}
              >
                {note}
              </Text>
            ))}
          </View>
        );
      })}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Otros cargos
// ---------------------------------------------------------------------------

function OtrosCargos({ input }: { input: RepresentationInput }): ReactElement | null {
  const cargos = input.document.otrosCargos ?? [];
  if (cargos.length === 0) return null;
  const currency = input.snapshot.resumen.codigoTipoMoneda.codigoMoneda;

  return (
    <Section title="Otros cargos">
      {cargos.map((cargo, index) => (
        <View key={`cargo-${String(index)}`} style={styles.totalsRow}>
          <View style={{ flexGrow: 1, flexShrink: 1, paddingRight: 8 }}>
            <Text>{cargo.detalle}</Text>
            <Text style={{ fontSize: 7, color: MUTED }}>
              {[
                cargo.tipoDocumentoOTROS ??
                  labelOnly(OTROS_CARGOS_LABELS, cargo.tipoDocumentoOC),
                cargo.nombreTercero ?? "",
                cargo.identificacionTercero === undefined
                  ? ""
                  : identity(cargo.identificacionTercero),
                cargo.porcentajeOC === undefined
                  ? ""
                  : `${formatQuantityForDisplay(cargo.porcentajeOC)}%`,
              ]
                .filter((part) => part !== "")
                .join(" · ")}
            </Text>
          </View>
          <Text style={{ fontWeight: 600 }}>
            {formatMoneyForDisplay(cargo.montoCargo, currency)}
          </Text>
        </View>
      ))}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Información de referencia
// ---------------------------------------------------------------------------

/**
 * A note must show the clave of the document it corrects, so this block is
 * drawn from the data rather than from the document type: whenever the
 * frozen input carries references, they are printed.
 */
function Referencias({ input }: { input: RepresentationInput }): ReactElement | null {
  const referencias = input.document.informacionReferencia ?? [];
  if (referencias.length === 0) return null;

  return (
    <Section title="Documento de referencia">
      {referencias.map((referencia, index) => (
        <View key={`ref-${String(index)}`} style={{ marginBottom: 2 }}>
          <Field
            label="Documento"
            value={
              referencia.tipoDocRefOTRO ??
              labelOnly(TIPO_DOC_REFERENCIA_LABELS, referencia.tipoDocIR)
            }
          />
          <Field
            label="Número"
            value={
              referencia.numero === undefined
                ? ""
                : referencia.numero.length === 50
                  ? formatClave(referencia.numero)
                  : referencia.numero
            }
          />
          <Field label="Fecha" value={formatDate(referencia.fechaEmisionIR)} />
          <Field
            label="Razón"
            value={
              referencia.razon ??
              referencia.codigoReferenciaOTRO ??
              labelOnly(CODIGO_REFERENCIA_LABELS, referencia.codigo)
            }
          />
        </View>
      ))}
    </Section>
  );
}

// ---------------------------------------------------------------------------
// Totals: what the buyer reads
// ---------------------------------------------------------------------------

interface AmountRow {
  label: string;
  value: string;
  /** Printed even when the value is zero. */
  always?: boolean;
}

/**
 * The totals a buyer needs, in the order they add up in their head:
 * subtotal, discounts, each tax, other charges, total. Every value is a
 * stored string; the order is presentation, and nothing here sums.
 *
 * The twelve gravado/exento/exonerado/no-sujeto buckets and the net-sale
 * figure are an accountant's view of the same document. They are in the
 * fiscal band, not here.
 */
function Totals({
  input,
  layout,
}: {
  input: RepresentationInput;
  layout: Layout;
}): ReactElement {
  const resumen = input.snapshot.resumen;
  const currency = resumen.codigoTipoMoneda.codigoMoneda;
  const money = (value: string): string =>
    formatMoneyForDisplay(value, currency);

  const before: AmountRow[] = [
    { label: "Subtotal", value: resumen.totalVenta, always: true },
    { label: "Descuentos", value: resumen.totalDescuentos },
  ].filter((row) => row.always === true || !isZeroAmount(row.value));

  const taxes: AmountRow[] =
    resumen.totalDesgloseImpuesto.length === 0
      ? [{ label: "Impuestos", value: resumen.totalImpuesto }]
      : resumen.totalDesgloseImpuesto.map((desglose) => ({
          label: taxLabel(desglose.codigo, desglose.codigoTarifaIVA, undefined),
          value: desglose.totalMontoImpuesto,
        }));

  const after: AmountRow[] = [
    {
      label: "Impuesto asumido por el emisor/fábrica",
      value: resumen.totalImpAsumEmisorFabrica,
    },
    { label: "IVA devuelto", value: resumen.totalIVADevuelto },
    { label: "Otros cargos", value: resumen.totalOtrosCargos },
  ].filter((row) => !isZeroAmount(row.value));

  return (
    /* Deliberately wrappable. `wrap={false}` here read as "keep the totals
       together", but react-pdf implements it as "this block may not be split",
       and a block taller than the media box is not moved to a fresh page --
       it is drawn once, clipped, and the page count silently DROPS. Measured
       at 60 `totalDesgloseImpuesto` sub-rows: one page, money rows off the
       paper, `renderToBuffer` resolving happily and `last_error` empty. Losing
       money rows off a fiscal document without a single word of complaint is
       strictly worse than totals that continue overleaf. */
    <View style={styles.totalsWrap}>
      <View style={styles.totals}>
        {[...before, ...taxes, ...after].map((row, index) => (
          <View key={`total-${String(index)}`} style={styles.totalsRow}>
            <Text>{row.label}</Text>
            <Text>{money(row.value)}</Text>
          </View>
        ))}
        <View
          style={[styles.totalsGrand, { borderTopColor: layout.accent }]}
          wrap={false}
        >
          <Text>Total</Text>
          <Text>{money(resumen.totalComprobante)}</Text>
        </View>
      </View>
    </View>
  );
}

// ---------------------------------------------------------------------------
// The issuer's own notes
// ---------------------------------------------------------------------------

/**
 * Free text the issuer chose: how to pay, and a closing line. Neither is in
 * the signed XML, which is why each sits in its own labelled box rather than
 * among the document's fields -- a reader must be able to tell what the
 * issuer added from what the comprobante says.
 */
function IssuerNotes({ layout }: { layout: Layout }): ReactElement | null {
  if (layout.paymentInstructions === null && layout.footerNote === null) {
    return null;
  }
  return (
    <View style={styles.columns}>
      {layout.paymentInstructions === null ? null : (
        <View style={[styles.column, styles.notesBox]} wrap={false}>
          <Text style={styles.notesTitle}>Formas de pago</Text>
          <Text>{layout.paymentInstructions}</Text>
        </View>
      )}
      {layout.footerNote === null ? null : (
        <View style={[styles.column, styles.notesBox]} wrap={false}>
          <Text>{layout.footerNote}</Text>
        </View>
      )}
    </View>
  );
}

// ---------------------------------------------------------------------------
// The fiscal band
// ---------------------------------------------------------------------------

/**
 * `ResumenFactura`'s buckets, for the fiscal band. Every bucket that carries
 * a value, plus TotalVenta, TotalVentaNeta and TotalImpuesto unconditionally:
 * printing all 23 when 15 are zero buries the ones an accountant came for.
 */
function fiscalResumenRows(resumen: CalculatedResumen): AmountRow[] {
  return [
    { label: "Total serv. gravados", value: resumen.totalServGravados },
    { label: "Total serv. exentos", value: resumen.totalServExentos },
    { label: "Total serv. exonerados", value: resumen.totalServExonerado },
    { label: "Total serv. no sujetos", value: resumen.totalServNoSujeto },
    { label: "Total merc. gravadas", value: resumen.totalMercanciasGravadas },
    { label: "Total merc. exentas", value: resumen.totalMercanciasExentas },
    { label: "Total merc. exoneradas", value: resumen.totalMercExonerada },
    { label: "Total merc. no sujetas", value: resumen.totalMercNoSujeta },
    { label: "Total gravado", value: resumen.totalGravado },
    { label: "Total exento", value: resumen.totalExento },
    { label: "Total exonerado", value: resumen.totalExonerado },
    { label: "Total no sujeto", value: resumen.totalNoSujeto },
    { label: "Total venta", value: resumen.totalVenta, always: true },
    { label: "Total venta neta", value: resumen.totalVentaNeta, always: true },
    { label: "Total impuesto", value: resumen.totalImpuesto, always: true },
  ].filter((row) => row.always === true || !isZeroAmount(row.value));
}

function QrCode({ clave }: { clave: string }): ReactElement {
  const geometry = qrGeometry(clave);
  return (
    <View style={styles.qrBlock} wrap={false}>
      <Svg
        width={QR_SIZE_POINTS}
        height={QR_SIZE_POINTS}
        viewBox={`0 0 ${String(geometry.size)} ${String(geometry.size)}`}
      >
        {geometry.rects.map((rect, index) => (
          <Rect
            key={`qr-${String(index)}`}
            x={rect.x}
            y={rect.y}
            width={rect.width}
            height={rect.height}
            fill={INK}
          />
        ))}
      </Svg>
      <Text style={styles.qrCaption}>Código QR de la clave</Text>
    </View>
  );
}

/**
 * Everything the signed XML says that a buyer does not need to read, set
 * small and last. With the QR, when the issuer enabled it, at the right --
 * art. 5 places it "en la parte inferior derecha".
 */
function FiscalBand({
  input,
  layout,
}: {
  input: RepresentationInput;
  layout: Layout;
}): ReactElement {
  const doc = input.document;
  const resumen = input.snapshot.resumen;
  const currency = resumen.codigoTipoMoneda.codigoMoneda;
  const money = (value: string): string =>
    formatMoneyForDisplay(value, currency);

  return (
    <View style={styles.fiscalBand}>
      <View style={styles.fiscalText}>
        <Text style={styles.fiscalTitle}>Información fiscal</Text>
        {/* On a line of its own: grouped in fives it is wider than a
            column, and a clave broken mid-group is a clave misread. */}
        <Text style={styles.fiscalClave}>
          {`Clave numérica ${formatClave(input.clave)}`}
        </Text>
        <View style={styles.fiscalColumns}>
          <View style={styles.column}>
            <FiscalField label="Consecutivo" value={input.numeroConsecutivo} />
            <FiscalField label="Actividad económica" value={doc.codigoActividadEmisor} />
            <FiscalField
              label="Actividad del cliente"
              value={doc.codigoActividadReceptor ?? ""}
            />
            <FiscalField
              label="Ubicación del emisor"
              value={locationCodes(doc.emisor.ubicacion)}
            />
            <FiscalField
              label="Ubicación del cliente"
              value={locationCodes(doc.receptor?.ubicacion)}
            />
            <FiscalField
              label="Reg. fiscal 8707"
              value={doc.emisor.registrofiscal8707 ?? ""}
            />
            <FiscalField
              label="Condición de venta"
              value={describeCode(CONDICION_VENTA_LABELS, doc.condicionVenta)}
            />
          </View>
          <View style={styles.column}>
            {fiscalResumenRows(resumen).map((row) => (
              <FiscalAmount key={row.label} label={row.label} value={money(row.value)} />
            ))}
            {resumen.totalDesgloseImpuesto.map((desglose, index) => (
              <FiscalAmount
                key={`desglose-${String(index)}`}
                label={[
                  describeCode(IMPUESTO_LABELS, desglose.codigo),
                  desglose.codigoTarifaIVA === undefined
                    ? ""
                    : describeCode(TARIFA_IVA_LABELS, desglose.codigoTarifaIVA),
                ]
                  .filter((part) => part !== "")
                  .join(" · ")}
                value={money(desglose.totalMontoImpuesto)}
              />
            ))}
            <FiscalAmount
              label="Total comprobante"
              value={money(resumen.totalComprobante)}
            />
          </View>
        </View>
      </View>
      {layout.qr ? <QrCode clave={input.clave} /> : null}
    </View>
  );
}

// ---------------------------------------------------------------------------
// Footer
// ---------------------------------------------------------------------------

/**
 * Deliberately minimal, and repeated on every page. It says the one thing
 * that is certainly true and that a reader needs -- this page is a view, and
 * the signed XML is the document -- plus the clave, because it is the only
 * identifier on a sheet torn out of a stack.
 *
 * No authorization legend: MH-DGT-RES-0027-2024 requires none, and the
 * resolutions older systems still cite on their footers are the ones its
 * art. 12 repealed.
 */
function Footer({ input }: { input: RepresentationInput }): ReactElement {
  return (
    <View style={styles.footer} fixed>
      <View style={styles.footerRow}>
        <Text style={{ flexShrink: 1 }}>
          Representación gráfica de un comprobante electrónico. El documento
          legal es el XML firmado electrónicamente.
        </Text>
        <Text
          style={{ flexShrink: 0 }}
          render={({ pageNumber, totalPages }) =>
            `${String(pageNumber)} / ${String(totalPages)}`
          }
        />
      </View>
      <Text>{`Clave ${formatClave(input.clave)}`}</Text>
    </View>
  );
}

// ---------------------------------------------------------------------------
// The document
// ---------------------------------------------------------------------------

/**
 * Builds the element tree for one document. Kept separate from
 * `renderRepresentation` so that a text renderer can walk exactly the same
 * tree the PDF is drawn from: two renderers over one tree cannot disagree
 * about what the page says, whereas two independent layouts inevitably do.
 */
export function buildDocument(input: RepresentationInput): PdfDocumentElement {
  const layout = layoutFor(input.branding);
  const title = DOCUMENT_TITLES[input.documentType] ?? input.documentType;

  return (
    <Document
      title={`${title} ${input.numeroConsecutivo}`}
      author={input.document.emisor.nombre}
      subject={`Clave ${input.clave}`}
      creator="Timbre"
      producer="Timbre"
    >
      <Page size="A4" style={styles.page}>
        <Header input={input} layout={layout} />
        <BuyerAndTerms input={input} />
        {/* Above the lines, not below them: on a credit note this block
            answers "what does this correct?", and that is the first thing
            a reader needs, not a footnote after the total. */}
        <Referencias input={input} />
        <LineTable input={input} layout={layout} />
        <OtrosCargos input={input} />
        <Totals input={input} layout={layout} />
        <IssuerNotes layout={layout} />
        <FiscalBand input={input} layout={layout} />
        <Footer input={input} />
      </Page>
    </Document>
  );
}

/**
 * Renders the printable representation of an accepted document.
 *
 * `renderToBuffer` resolving is not proof of a readable PDF: a render cut
 * short by memory pressure can still produce a structurally valid file --
 * fonts embedded, page tree present -- that never reached the step that
 * draws text onto the page (see `pdf-content.ts`'s docblock; this is exactly
 * what happened to a real document during the burst-load incident that
 * `pdfPageCount` was written to diagnose). Checked here rather than left to
 * whoever opens the PDF next, so a render this hollow fails loudly -- caught
 * by `runner.ts` the same as any other render error, recorded in
 * `last_error`, and retried by the same policy -- instead of being stored as
 * a successful, blank artifact.
 *
 * @returns the PDF bytes, ready to be stored as the `representation_pdf`
 *   artifact. Nothing here touches fiscal state; a failure leaves the
 *   invoice exactly as accepted.
 */
export async function renderRepresentation(
  input: RepresentationInput,
): Promise<Uint8Array> {
  registerFonts();
  const buffer = await renderToBuffer(buildDocument(input));
  const bytes = new Uint8Array(buffer);
  if (pdfPageCount(bytes) === 0) {
    throw new Error(
      "the rendered PDF has no drawn text -- refusing to store a blank representation",
    );
  }
  return bytes;
}

// ---------------------------------------------------------------------------
// The same document, as text
// ---------------------------------------------------------------------------

/** What {@link renderToText} puts between two adjacent text nodes. */
const TEXT_SEPARATOR = " ";

/**
 * Appends every string this subtree would draw, in the order it draws them.
 *
 * react-pdf's `Document`, `Page`, `View` and `Text` are host elements -- their
 * `type` is the string `"DOCUMENT"`, `"TEXT"` and so on -- so descending
 * through `props.children` reaches everything they contain. The layout's own
 * pieces (`Field`, `Section`, `LineTable`, ...) are plain function
 * components, and walking their children alone would stop at the component
 * boundary and collect nothing; calling one yields the subtree it would have
 * rendered. That is safe here, and only here, because not one of them holds
 * state or uses a hook: invoking it is a pure function call over its props.
 *
 * A `render` callback (the footer's page numbers) is deliberately not
 * invoked. Its arguments -- which page of how many -- exist only once
 * react-pdf has laid the document out, and inventing them would put a
 * string on this page that the PDF does not necessarily show.
 */
function collectText(node: ReactNode, into: string[]): void {
  if (node === null || node === undefined || typeof node === "boolean") return;

  if (typeof node === "string") {
    into.push(node);
    return;
  }

  if (typeof node === "number") {
    // A raw number reaching the page would mean a value bypassed format.ts.
    // Record it verbatim rather than dropping it, so a test can catch it.
    into.push(String(node));
    return;
  }

  if (Array.isArray(node)) {
    for (const child of node) collectText(child, into);
    return;
  }

  const element = node as ReactElement<{ children?: ReactNode }>;
  if (typeof element.type === "function") {
    const render = element.type as (props: unknown) => ReactNode;
    collectText(render(element.props), into);
    return;
  }
  if (element.props !== undefined) collectText(element.props.children, into);
}

/**
 * The same document {@link renderRepresentation} draws, flattened to the
 * strings it puts on the page, in document order.
 *
 * Nothing outside tests calls this. It exists so an assertion can be about a
 * *value* -- "this exact money string is shown" -- rather than about glyphs
 * recovered from PDF bytes, and so a purely visual change cannot break a
 * correctness test. The load-bearing detail is that it walks the element tree
 * `buildDocument` returns, the very tree `renderToBuffer` is handed: a text
 * assertion cannot pass against a tree the PDF does not render. A second,
 * independently-written serializer would prove only that the serializer
 * agrees with itself.
 *
 * Asynchronous purely to mirror `renderRepresentation`, so the two are called
 * the same way; the walk itself is synchronous.
 */
export async function renderToText(
  input: RepresentationInput,
): Promise<string> {
  const texts: string[] = [];
  collectText(buildDocument(input), texts);
  return texts.join(TEXT_SEPARATOR);
}
