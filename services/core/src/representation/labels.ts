/**
 * Human-readable Spanish names for the Hacienda code lists that appear on a
 * printed representation.
 *
 * Every label here was lifted from the `<xs:documentation>` on the matching
 * `<xs:enumeration>` in `resources/hacienda/v4.4/FacturaElectronica_V4.4.xsd`
 * -- the same vendored, checksum-pinned bytes the validator runs against --
 * rather than written from memory, because a buyer reading "Consignación"
 * where the XML said "Crédito" is the same class of error as printing the
 * wrong total.
 *
 * Two deliberate departures from the XSD text. Its documentation carries
 * obvious typographic slips ("Impuesto unico a los combustivos", "Nota de
 * debido electrónica") and inconsistent casing; those are corrected here,
 * because the label is a courtesy for a human and the *code* beside it is
 * what carries fiscal meaning. And an unrecognized code is never swallowed:
 * `describeCode` falls back to printing the raw code, so a value this table
 * has not caught up with still reaches the page instead of vanishing.
 */

/** CondicionVenta (FE 4.4 inline enumeration; note there is no 09 or 11). */
export const CONDICION_VENTA_LABELS: Record<string, string> = {
  "01": "Contado",
  "02": "Crédito",
  "03": "Consignación",
  "04": "Apartado",
  "05": "Arrendamiento con opción de compra",
  "06": "Arrendamiento en función financiera",
  "07": "Cobro a favor de un tercero",
  "08": "Servicios prestados al Estado a crédito",
  "10": "Venta a crédito en IVA hasta 90 días (artículo 27, LIVA)",
  "12": "Venta de mercancía no nacionalizada",
  "13": "Venta de bienes usados a no contribuyente",
  "14": "Arrendamiento operativo",
  "15": "Arrendamiento financiero",
  "99": "Otros",
};

/** TipoMedioPago. */
export const MEDIO_PAGO_LABELS: Record<string, string> = {
  "01": "Efectivo",
  "02": "Tarjeta",
  "03": "Cheque",
  "04": "Transferencia o depósito bancario",
  "05": "Recaudado por terceros",
  "06": "SINPE Móvil",
  "07": "Plataforma digital",
  "99": "Otros",
};

/** IdentificacionType/Tipo. */
export const IDENTIFICACION_LABELS: Record<string, string> = {
  "01": "Cédula física",
  "02": "Cédula jurídica",
  "03": "DIMEX",
  "04": "NITE",
  "05": "Extranjero no domiciliado",
  "06": "No contribuyente",
};

/** CodigoImpuestoType. */
export const IMPUESTO_LABELS: Record<string, string> = {
  "01": "Impuesto al Valor Agregado",
  "02": "Impuesto selectivo de consumo",
  "03": "Impuesto único a los combustibles",
  "04": "Impuesto específico de bebidas alcohólicas",
  "05": "Impuesto específico de bebidas envasadas sin alcohol y jabones de tocador",
  "06": "Impuesto a los productos de tabaco",
  "07": "IVA (cálculo especial)",
  "08": "IVA régimen de bienes usados (factor)",
  "12": "Impuesto específico al cemento",
  "99": "Otros",
};

/**
 * CodigoImpuestoType, as a buyer reads it beside an amount: "IVA", not
 * "Impuesto al Valor Agregado". The full names above stay in the fiscal band.
 */
export const IMPUESTO_SHORT_LABELS: Record<string, string> = {
  "01": "IVA",
  "02": "Selectivo de consumo",
  "03": "Único a los combustibles",
  "04": "Bebidas alcohólicas",
  "05": "Bebidas sin alcohol y jabones",
  "06": "Tabaco",
  "07": "IVA (cálculo especial)",
  "08": "IVA bienes usados",
  "12": "Cemento",
  "99": "Otro impuesto",
};

/** CodigoTarifaIVAType (anexo nota 8.1). */
export const TARIFA_IVA_LABELS: Record<string, string> = {
  "01": "Tarifa 0% (artículo 32, num. 1, RLIVA)",
  "02": "Tarifa reducida 1%",
  "03": "Tarifa reducida 2%",
  "04": "Tarifa reducida 4%",
  "05": "Transitorio 0%",
  "06": "Transitorio 4%",
  "07": "Tarifa transitoria 8%",
  "08": "Tarifa general 13%",
  "09": "Tarifa reducida 0,5%",
  "10": "Tarifa exenta",
  "11": "Tarifa 0% sin derecho a crédito",
};

/** CodigoDescuentoType. */
export const DESCUENTO_LABELS: Record<string, string> = {
  "01": "Descuento por regalía",
  "02": "Descuento por regalía con IVA cobrado al cliente",
  "03": "Descuento por bonificación",
  "04": "Descuento por volumen",
  "05": "Descuento por temporada",
  "06": "Descuento promocional",
  "07": "Descuento comercial",
  "08": "Descuento por frecuencia",
  "09": "Descuento sostenido",
  "99": "Otros descuentos",
};

/** TipoDocOtrosCargosType. */
export const OTROS_CARGOS_LABELS: Record<string, string> = {
  "01": "Contribución parafiscal",
  "02": "Timbre de la Cruz Roja",
  "03": "Timbre del Benemérito Cuerpo de Bomberos de Costa Rica",
  "04": "Cobro de un tercero",
  "05": "Costos de exportación",
  "06": "Impuesto de servicio 10%",
  "07": "Timbre de colegios profesionales",
  "08": "Depósitos de garantía",
  "09": "Multas o penalizaciones",
  "10": "Intereses moratorios",
  "99": "Otros cargos",
};

/** TipoDocReferenciaType. */
export const TIPO_DOC_REFERENCIA_LABELS: Record<string, string> = {
  "01": "Factura electrónica",
  "02": "Nota de débito electrónica",
  "03": "Nota de crédito electrónica",
  "04": "Tiquete electrónico",
  "05": "Nota de despacho",
  "06": "Contrato",
  "07": "Procedimiento",
  "08": "Comprobante emitido en contingencia",
  "09": "Devolución de mercadería",
  "10": "Comprobante rechazado por el Ministerio de Hacienda",
  "11": "Sustituye factura rechazada por el receptor",
  "12": "Sustituye factura de exportación",
  "13": "Facturación de mes vencido",
  "14": "Comprobante aportado por contribuyente de régimen especial",
  "15": "Sustituye una factura electrónica de compra",
  "16": "Comprobante de proveedor no domiciliado",
  "17": "Nota de crédito a factura electrónica de compra",
  "18": "Nota de débito a factura electrónica de compra",
  "19": "Factura electrónica de exportación",
  "20": "Recibo electrónico de pago",
  "99": "Otros",
};

/** CodigoReferenciaType. */
export const CODIGO_REFERENCIA_LABELS: Record<string, string> = {
  "01": "Anula documento de referencia",
  "02": "Corrige texto del documento de referencia",
  "04": "Referencia a otro documento",
  "05": "Sustituye comprobante provisional por contingencia",
  "06": "Devolución de mercancía",
  "07": "Sustituye comprobante electrónico",
  "08": "Factura endosada",
  "09": "Nota de crédito financiera",
  "10": "Nota de débito financiera",
  "11": "Proveedor no domiciliado",
  "12": "Crédito por exoneración posterior a la facturación",
  "13": "Anula documento de referencia por error material",
  "14": "Corrige monto por error material",
  "15": "Sustituye comprobante electrónico por error material",
  "16": "Sustituye comprobante electrónico rechazado",
  "99": "Otros",
};

/** The four v4.4 sale documents, by their printed title. */
export const DOCUMENT_TITLES: Record<string, string> = {
  FE: "Factura Electrónica",
  TE: "Tiquete Electrónico",
  NC: "Nota de Crédito Electrónica",
  ND: "Nota de Débito Electrónica",
};

/**
 * `"08"` becomes `"08 · Tarifa general 13%"`. An unknown code degrades to
 * the bare code rather than to an empty cell -- printing nothing where the
 * XML carried a value is the one outcome worse than printing a code the
 * reader has to look up.
 */
export function describeCode(
  table: Record<string, string>,
  code: string | undefined,
): string {
  if (code === undefined) return "";
  const label = table[code];
  return label === undefined ? code : `${code} · ${label}`;
}

/**
 * `"01"` becomes `"Contado"`: the label alone, for the part of the page a
 * buyer reads. The code is an encoding of the same fact, and the coded form
 * (`describeCode`) is kept for the fiscal band. Unknown codes still degrade
 * to the bare code, never to an empty cell.
 */
export function labelOnly(
  table: Record<string, string>,
  code: string | undefined,
): string {
  if (code === undefined) return "";
  return table[code] ?? code;
}
