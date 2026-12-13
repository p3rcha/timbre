import { z } from "zod";

/**
 * FE v4.4 code tables.
 *
 * Every array below is copied verbatim from the enumerations in the official
 * `FacturaElectronica_V4.4.xsd` (cross-checked against the conformance matrix's
 * "Code table" column). Nothing here is invented: where the April-2026 PDF and
 * the retrieved XSD disagree, the XSD wins and the decision is recorded in
 * `docs/fiscal/fe-v4.4-conformance-matrix.md` (e.g. reference reason code 17 is
 * intentionally absent from CODIGO_REFERENCIA_CODES).
 *
 * Public names are English; the allowed values are the official codes.
 */

// -- Identificacion: Tipo (01..06) ------------------------------------------
export const IDENTIFICACION_TIPOS = [
  "01",
  "02",
  "03",
  "04",
  "05",
  "06",
] as const;
export const identificacionTipoSchema = z.enum(IDENTIFICACION_TIPOS);
export type IdentificacionTipo = (typeof IDENTIFICACION_TIPOS)[number];

// -- CondicionVenta (XSD: 01..08, 10, 12..15, 99 — note: no 09 or 11) -------
export const CONDICION_VENTA_CODES = [
  "01",
  "02",
  "03",
  "04",
  "05",
  "06",
  "07",
  "08",
  "10",
  "12",
  "13",
  "14",
  "15",
  "99",
] as const;
export const condicionVentaSchema = z.enum(CONDICION_VENTA_CODES);
export type CondicionVenta = (typeof CONDICION_VENTA_CODES)[number];

/** CondicionVenta values that make the sale a credit sale (require plazoCredito). */
export const CONDICION_VENTA_CREDIT_CODES = ["02", "08", "10"] as const;

// -- CodigoComercial / CodigoComercialSurtido: Tipo (01..04, 99) ------------
export const CODIGO_COMERCIAL_TIPOS = [
  "01",
  "02",
  "03",
  "04",
  "99",
] as const;
export const codigoComercialTipoSchema = z.enum(CODIGO_COMERCIAL_TIPOS);
export type CodigoComercialTipo = (typeof CODIGO_COMERCIAL_TIPOS)[number];

// -- UnidadMedida (UnidadMedidaType enumeration, verbatim) ------------------
export const UNIDAD_MEDIDA_CODES = [
  "1", "´", "´´", "°C", "1/m", "A", "A/m", "A/m²", "Acv", "Al", "Alc", "B",
  "Bq", "C", "C/kg", "C/m²", "C/m³", "Cc", "Cd", "cd/m²", "Cm", "cm", "Cu",
  "D", "eV", "F", "F/m", "Fa", "G", "Gal", "Gy", "Gy/s", "h", "H", "H/m", "Hz",
  "I", "J", "J/(kg·K)", "J/(mol·K)", "J/K", "J/kg", "J/m³", "J/mol", "K", "Kat",
  "kat/m³", "Kg", "kg/m³", "Km", "Kw", "kWh", "L", "Lm", "Ln", "Lx", "M", "m/s",
  "m/s²", "m²", "m³", "Min", "mL", "Mm", "Mol", "mol/m³", "N", "N/m", "N·m",
  "Np", "º", "Os", "Otros", "Oz", "Pa", "Pa·s", "Qq", "Rad", "rad/s", "rad/s²",
  "S", "s", "Sp", "Spe", "Sr", "St", "Sv", "t", "T", "U", "Ua", "Unid", "V",
  "V/m", "W", "W/(m·K)", "W/(m²·sr)", "W/m²", "W/sr", "Wb", "Ω",
] as const;
export const unidadMedidaSchema = z.enum(UNIDAD_MEDIDA_CODES);
export type UnidadMedida = (typeof UNIDAD_MEDIDA_CODES)[number];

// -- TipoTransaccion (01..13) -----------------------------------------------
export const TIPO_TRANSACCION_CODES = [
  "01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12", "13",
] as const;
export const tipoTransaccionSchema = z.enum(TIPO_TRANSACCION_CODES);
export type TipoTransaccion = (typeof TIPO_TRANSACCION_CODES)[number];

// -- CodigoDescuento (01..09, 99) -------------------------------------------
export const CODIGO_DESCUENTO_CODES = [
  "01", "02", "03", "04", "05", "06", "07", "08", "09", "99",
] as const;
export const codigoDescuentoSchema = z.enum(CODIGO_DESCUENTO_CODES);
export type CodigoDescuento = (typeof CODIGO_DESCUENTO_CODES)[number];

// -- CodigoImpuesto (01..08, 12, 99) ----------------------------------------
export const CODIGO_IMPUESTO_CODES = [
  "01", "02", "03", "04", "05", "06", "07", "08", "12", "99",
] as const;
export const codigoImpuestoSchema = z.enum(CODIGO_IMPUESTO_CODES);
export type CodigoImpuesto = (typeof CODIGO_IMPUESTO_CODES)[number];

/** Impuesto codes that require the DatosImpuestoEspecifico sub-node (nota 8). */
export const CODIGO_IMPUESTO_ESPECIFICO_CODES = ["03", "04", "05", "06"] as const;

// -- CodigoTarifaIVA (01..11) -----------------------------------------------
export const CODIGO_TARIFA_IVA_CODES = [
  "01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11",
] as const;
export const codigoTarifaIvaSchema = z.enum(CODIGO_TARIFA_IVA_CODES);
export type CodigoTarifaIva = (typeof CODIGO_TARIFA_IVA_CODES)[number];

// -- Exoneracion: TipoDocumentoEX1 (TipoExoneracionType 01..11, 99) ---------
export const TIPO_EXONERACION_CODES = [
  "01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "99",
] as const;
export const tipoExoneracionSchema = z.enum(TIPO_EXONERACION_CODES);
export type TipoExoneracion = (typeof TIPO_EXONERACION_CODES)[number];

// -- Exoneracion: NombreInstitucion (01..12, 99) ----------------------------
export const NOMBRE_INSTITUCION_CODES = [
  "01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12", "99",
] as const;
export const nombreInstitucionSchema = z.enum(NOMBRE_INSTITUCION_CODES);
export type NombreInstitucion = (typeof NOMBRE_INSTITUCION_CODES)[number];

// -- IVACobradoFabrica (01, 02) ---------------------------------------------
export const IVA_COBRADO_FABRICA_CODES = ["01", "02"] as const;
export const ivaCobradoFabricaSchema = z.enum(IVA_COBRADO_FABRICA_CODES);
export type IvaCobradoFabrica = (typeof IVA_COBRADO_FABRICA_CODES)[number];

// -- TipoDocumentoOC (TipoDocOtrosCargosType 01..10, 99) --------------------
export const TIPO_DOC_OTROS_CARGOS_CODES = [
  "01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "99",
] as const;
export const tipoDocOtrosCargosSchema = z.enum(TIPO_DOC_OTROS_CARGOS_CODES);
export type TipoDocOtrosCargos = (typeof TIPO_DOC_OTROS_CARGOS_CODES)[number];

// -- TipoMedioPago (01..07, 99) ---------------------------------------------
export const TIPO_MEDIO_PAGO_CODES = [
  "01", "02", "03", "04", "05", "06", "07", "99",
] as const;
export const tipoMedioPagoSchema = z.enum(TIPO_MEDIO_PAGO_CODES);
export type TipoMedioPago = (typeof TIPO_MEDIO_PAGO_CODES)[number];

// -- InformacionReferencia: TipoDocIR (TipoDocReferenciaType) ---------------
// XSD contains 01..20 plus 99. April-2026 codes 19 & 20 are present here.
export const TIPO_DOC_REFERENCIA_CODES = [
  "01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12", "13",
  "14", "15", "16", "17", "18", "19", "20", "99",
] as const;
export const tipoDocReferenciaSchema = z.enum(TIPO_DOC_REFERENCIA_CODES);
export type TipoDocReferencia = (typeof TIPO_DOC_REFERENCIA_CODES)[number];

// -- InformacionReferencia: Codigo (CodigoReferenciaType) -------------------
// XSD contains 01, 02, 04..16, 99 (note: no 03, and no 17). Resolved against
// the Apr-2026 annex (nota 9 + footnote 35): code 17 is "Pago a comprobante
// electronico" and is exclusive to the Recibo Electronico de Pago, so the FE
// XSD's omission is intentional. Code 17 stays out of this enumeration for
// every document type Timbre issues.
export const CODIGO_REFERENCIA_CODES = [
  "01", "02", "04", "05", "06", "07", "08", "09", "10", "11", "12", "13", "14",
  "15", "16", "99",
] as const;
export const codigoReferenciaSchema = z.enum(CODIGO_REFERENCIA_CODES);
export type CodigoReferencia = (typeof CODIGO_REFERENCIA_CODES)[number];

// -- CodigoMoneda (ISO-4217 subset enumerated by CodigoMonedaType) ----------
export const MONEDA_CODES = [
  "AED", "AFN", "ALL", "AMD", "ANG", "AOA", "ARS", "AUD", "AWG", "AZN", "BAM",
  "BBD", "BDT", "BGN", "BHD", "BIF", "BMD", "BND", "BOB", "BOV", "BRL", "BSD",
  "BTN", "BWP", "BYR", "BZD", "CAD", "CDF", "CHE", "CHF", "CHW", "CLF", "CLP",
  "CNY", "COP", "COU", "CRC", "CUC", "CUP", "CVE", "CZK", "DJF", "DKK", "DOP",
  "DZD", "EGP", "ERN", "ETB", "EUR", "FJD", "FKP", "GBP", "GEL", "GHS", "GIP",
  "GMD", "GNF", "GTQ", "GYD", "HKD", "HNL", "HRK", "HTG", "HUF", "IDR", "ILS",
  "INR", "IQD", "IRR", "ISK", "JMD", "JOD", "JPY", "KES", "KGS", "KHR", "KMF",
  "KPW", "KRW", "KWD", "KYD", "KZT", "LAK", "LBP", "LKR", "LRD", "LSL", "LYD",
  "MAD", "MDL", "MGA", "MKD", "MMK", "MNT", "MOP", "MRO", "MUR", "MVR", "MWK",
  "MXN", "MXV", "MYR", "MZN", "NAD", "NGN", "NIO", "NOK", "NPR", "NZD", "OMR",
  "PAB", "PEN", "PGK", "PHP", "PKR", "PLN", "PYG", "QAR", "RON", "RSD", "RUB",
  "RWF", "SAR", "SBD", "SCR", "SDG", "SEK", "SGD", "SHP", "SLL", "SOS", "SRD",
  "SSP", "STD", "SVC", "SYP", "SZL", "THB", "TJS", "TMT", "TND", "TOP", "TRY",
  "TTD", "TWD", "TZS", "UAH", "UGX", "USD", "USN", "UYI", "UYU", "UZS", "VEF",
  "VND", "VUV", "WST", "XAF", "XCD", "XDR", "XOF", "XPF", "XSU", "XUA", "YER",
  "ZAR", "ZMW", "ZWL",
] as const;
export const monedaSchema = z.enum(MONEDA_CODES);
export type Moneda = (typeof MONEDA_CODES)[number];
