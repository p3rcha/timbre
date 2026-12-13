import type {
  ElectronicInvoiceV44Input,
  Emisor,
  Receptor,
  Identificacion,
  Ubicacion,
  Telefono,
  CodigoComercial,
  LineaDetalle,
  Descuento,
  Impuesto,
  Exoneracion,
  DatosImpuestoEspecifico,
  OtrosCargos,
  InformacionReferencia,
  Otros,
} from "./invoice-schema";
import type {
  CalculatedElectronicInvoiceV44,
  CalculatedLine,
  CalculatedSurtidoComponent,
  CalculatedResumen,
} from "./calculator";

/**
 * Deterministic FE v4.4 XML emission.
 *
 * `generateFacturaElectronicaXml` renders the **unsigned** Hacienda
 * `FacturaElectronica` document from the validated caller input plus
 * the authoritative calculated totals. It is a pure function: same
 * inputs -> byte-identical output, every time.
 *
 * ## Design constraints (from the task brief), and how they are met
 *
 *  - **No generic object-to-XML serializer.** Every element is emitted by an
 *    explicit, named `build*` function that writes its children in the exact
 *    order of the corresponding `xs:sequence` in
 *    `resources/hacienda/v4.4/FacturaElectronica_V4.4.xsd`. The element order is
 *    NOT derived from JS object key order. The only shared primitive is the tiny
 *    {@link XmlWriter} (open/close/leaf + escaping); it carries no schema
 *    knowledge of its own.
 *
 *  - **Namespace.** The XSD has
 *    `targetNamespace="https://cdn.comprobanteselectronicos.go.cr/xml-schemas/v4.4/facturaElectronica"`,
 *    `elementFormDefault="qualified"`, and declares that same URI as the default
 *    (unprefixed) `xmlns`. Hacienda's canonical documents therefore put every FE
 *    element in that namespace with **no prefix** (default namespace). We
 *    reproduce exactly that: a single `xmlns="…facturaElectronica"` on the root,
 *    no prefix on any FE element. `xmlns:ds` is intentionally NOT declared here —
 *    the enveloped `ds:Signature` (and its namespace) is appended by the signing
 *    stage, not by this generator.
 *
 *  - **Decimal / code-table round-trip.** Tasks 5/6 hand us decimal and code
 *    values already as canonical strings (e.g. `"120.00000"`). We emit them
 *    verbatim; XML text escaping never touches digits, dots, or code letters, so
 *    `"120.00000"` appears in the XML as literally `120.00000` — no precision is
 *    added or dropped.
 *
 * ## Where each value comes from (input vs. calculated)
 *
 * The generator sources every field from its authoritative producer:
 *  - The **calculator** is authoritative for the derived monetary fields
 *    it computes: per line `MontoTotal`, `SubTotal`, `BaseImponible`,
 *    `ImpuestoAsumidoEmisorFabrica`, `ImpuestoNeto`, `MontoTotalLinea`; per
 *    surtido component `MontoTotalSurtido`, `SubTotalSurtido`,
 *    `BaseImponibleSurtido`; and the entire `ResumenFactura`.
 *  - The **validated input** is authoritative for everything else: identity,
 *    descriptive, and code-table fields, plus caller-supplied monetary values
 *    the matrix does not derive (per-tax `Impuesto/Monto`, discount amounts,
 *    exoneration amounts, specific-tax detail, etc.).
 *
 * Input detail lines and calculated lines are aligned by array index (the
 * calculator maps over `detalleServicio.lineaDetalle` in order); likewise a
 * line's input surtido components align by index with `calculatedLine.surtido`.
 */

/** The FE v4.4 target namespace — reproduced verbatim from the XSD. */
export const FE_V44_NAMESPACE =
  "https://cdn.comprobanteselectronicos.go.cr/xml-schemas/v4.4/facturaElectronica";

// ---------------------------------------------------------------------------
// XmlWriter — a minimal, schema-agnostic emission primitive
// ---------------------------------------------------------------------------

/** Escape a value for use as XML element text content. */
function escapeText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Escape a value for use inside a double-quoted XML attribute. */
function escapeAttribute(value: string): string {
  return escapeText(value).replace(/"/g, "&quot;");
}

/**
 * Tiny pretty-printing XML writer. It knows how to open/close elements, emit
 * leaf elements with escaped text, and manage indentation — nothing about the
 * FE schema. All schema structure lives in the `build*` functions below.
 */
class XmlWriter {
  private readonly parts: string[] = [];
  private depth = 0;
  private readonly indentUnit = "  ";

  private pad(): string {
    return this.indentUnit.repeat(this.depth);
  }

  private renderAttributes(attributes?: ReadonlyArray<[string, string]>): string {
    if (!attributes || attributes.length === 0) return "";
    return attributes
      .map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`)
      .join("");
  }

  /** Open a container element and indent subsequent children. */
  open(name: string, attributes?: ReadonlyArray<[string, string]>): void {
    this.parts.push(`${this.pad()}<${name}${this.renderAttributes(attributes)}>\n`);
    this.depth += 1;
  }

  /** Close the most recently opened container element. */
  close(name: string): void {
    this.depth -= 1;
    this.parts.push(`${this.pad()}</${name}>\n`);
  }

  /** Emit a leaf element with escaped text content. */
  leaf(
    name: string,
    value: string,
    attributes?: ReadonlyArray<[string, string]>,
  ): void {
    this.parts.push(
      `${this.pad()}<${name}${this.renderAttributes(attributes)}>${escapeText(value)}</${name}>\n`,
    );
  }

  toString(): string {
    return this.parts.join("");
  }
}

// ---------------------------------------------------------------------------
// Shared complex-type builders (bottom-up)
// ---------------------------------------------------------------------------

/** IdentificacionType: Tipo, Numero. */
function buildIdentificacion(
  w: XmlWriter,
  name: string,
  id: Identificacion,
): void {
  w.open(name);
  w.leaf("Tipo", id.tipo);
  w.leaf("Numero", id.numero);
  w.close(name);
}

/** UbicacionType: Provincia, Canton, Distrito, Barrio?, OtrasSenas. */
function buildUbicacion(w: XmlWriter, ubicacion: Ubicacion): void {
  w.open("Ubicacion");
  w.leaf("Provincia", ubicacion.provincia);
  w.leaf("Canton", ubicacion.canton);
  w.leaf("Distrito", ubicacion.distrito);
  if (ubicacion.barrio !== undefined) w.leaf("Barrio", ubicacion.barrio);
  w.leaf("OtrasSenas", ubicacion.otrasSenas);
  w.close("Ubicacion");
}

/** TelefonoType: CodigoPais, NumTelefono. */
function buildTelefono(w: XmlWriter, name: string, telefono: Telefono): void {
  w.open(name);
  w.leaf("CodigoPais", telefono.codigoPais);
  w.leaf("NumTelefono", telefono.numTelefono);
  w.close(name);
}

/** CodigoType (CodigoComercial): Tipo, Codigo. */
function buildCodigoComercial(w: XmlWriter, codigo: CodigoComercial): void {
  w.open("CodigoComercial");
  w.leaf("Tipo", codigo.tipo);
  w.leaf("Codigo", codigo.codigo);
  w.close("CodigoComercial");
}

// ---------------------------------------------------------------------------
// Emisor / Receptor
// ---------------------------------------------------------------------------

/**
 * EmisorType: Nombre, Identificacion, Registrofiscal8707?, NombreComercial?,
 * Ubicacion, Telefono?, CorreoElectronico (1..4).
 */
function buildEmisor(w: XmlWriter, emisor: Emisor): void {
  w.open("Emisor");
  w.leaf("Nombre", emisor.nombre);
  buildIdentificacion(w, "Identificacion", emisor.identificacion);
  if (emisor.registrofiscal8707 !== undefined) {
    w.leaf("Registrofiscal8707", emisor.registrofiscal8707);
  }
  if (emisor.nombreComercial !== undefined) {
    w.leaf("NombreComercial", emisor.nombreComercial);
  }
  buildUbicacion(w, emisor.ubicacion);
  if (emisor.telefono !== undefined) buildTelefono(w, "Telefono", emisor.telefono);
  for (const correo of emisor.correoElectronico) {
    w.leaf("CorreoElectronico", correo);
  }
  w.close("Emisor");
}

/**
 * ReceptorType: Nombre, Identificacion, NombreComercial?, Ubicacion?,
 * OtrasSenasExtranjero?, Telefono?, CorreoElectronico?.
 */
function buildReceptor(w: XmlWriter, receptor: Receptor): void {
  w.open("Receptor");
  w.leaf("Nombre", receptor.nombre);
  buildIdentificacion(w, "Identificacion", receptor.identificacion);
  if (receptor.nombreComercial !== undefined) {
    w.leaf("NombreComercial", receptor.nombreComercial);
  }
  if (receptor.ubicacion !== undefined) buildUbicacion(w, receptor.ubicacion);
  if (receptor.otrasSenasExtranjero !== undefined) {
    w.leaf("OtrasSenasExtranjero", receptor.otrasSenasExtranjero);
  }
  if (receptor.telefono !== undefined) buildTelefono(w, "Telefono", receptor.telefono);
  if (receptor.correoElectronico !== undefined) {
    w.leaf("CorreoElectronico", receptor.correoElectronico);
  }
  w.close("Receptor");
}

// ---------------------------------------------------------------------------
// LineaDetalle and its nested types
// ---------------------------------------------------------------------------

/** DescuentoType: MontoDescuento, CodigoDescuento, CodigoDescuentoOTRO?, NaturalezaDescuento?. */
function buildDescuento(w: XmlWriter, descuento: Descuento): void {
  w.open("Descuento");
  w.leaf("MontoDescuento", descuento.montoDescuento);
  w.leaf("CodigoDescuento", descuento.codigoDescuento);
  if (descuento.codigoDescuentoOTRO !== undefined) {
    w.leaf("CodigoDescuentoOTRO", descuento.codigoDescuentoOTRO);
  }
  if (descuento.naturalezaDescuento !== undefined) {
    w.leaf("NaturalezaDescuento", descuento.naturalezaDescuento);
  }
  w.close("Descuento");
}

/**
 * DatosImpuestoEspecifico: CantidadUnidadMedida, Porcentaje?, Proporcion?,
 * VolumenUnidadConsumo?, ImpuestoUnidad.
 */
function buildDatosImpuestoEspecifico(
  w: XmlWriter,
  datos: DatosImpuestoEspecifico,
): void {
  w.open("DatosImpuestoEspecifico");
  w.leaf("CantidadUnidadMedida", datos.cantidadUnidadMedida);
  if (datos.porcentaje !== undefined) w.leaf("Porcentaje", datos.porcentaje);
  if (datos.proporcion !== undefined) w.leaf("Proporcion", datos.proporcion);
  if (datos.volumenUnidadConsumo !== undefined) {
    w.leaf("VolumenUnidadConsumo", datos.volumenUnidadConsumo);
  }
  w.leaf("ImpuestoUnidad", datos.impuestoUnidad);
  w.close("DatosImpuestoEspecifico");
}

/**
 * ExoneracionType: TipoDocumentoEX1, TipoDocumentoOTRO?, NumeroDocumento,
 * Articulo?, Inciso?, NombreInstitucion, NombreInstitucionOtros?, FechaEmisionEX,
 * TarifaExonerada, MontoExoneracion.
 */
function buildExoneracion(w: XmlWriter, exoneracion: Exoneracion): void {
  w.open("Exoneracion");
  w.leaf("TipoDocumentoEX1", exoneracion.tipoDocumentoEX1);
  if (exoneracion.tipoDocumentoOTRO !== undefined) {
    w.leaf("TipoDocumentoOTRO", exoneracion.tipoDocumentoOTRO);
  }
  w.leaf("NumeroDocumento", exoneracion.numeroDocumento);
  if (exoneracion.articulo !== undefined) {
    w.leaf("Articulo", String(exoneracion.articulo));
  }
  if (exoneracion.inciso !== undefined) {
    w.leaf("Inciso", String(exoneracion.inciso));
  }
  w.leaf("NombreInstitucion", exoneracion.nombreInstitucion);
  if (exoneracion.nombreInstitucionOtros !== undefined) {
    w.leaf("NombreInstitucionOtros", exoneracion.nombreInstitucionOtros);
  }
  w.leaf("FechaEmisionEX", exoneracion.fechaEmisionEX);
  w.leaf("TarifaExonerada", exoneracion.tarifaExonerada);
  w.leaf("MontoExoneracion", exoneracion.montoExoneracion);
  w.close("Exoneracion");
}

/**
 * ImpuestoType: Codigo, CodigoImpuestoOTRO?, CodigoTarifaIVA?, Tarifa?,
 * FactorCalculoIVA?, DatosImpuestoEspecifico?, Monto, Exoneracion?.
 *
 * `Monto` is caller-supplied (the matrix gives it no formula); every field here
 * therefore comes from the validated input.
 */
function buildImpuesto(w: XmlWriter, impuesto: Impuesto): void {
  w.open("Impuesto");
  w.leaf("Codigo", impuesto.codigo);
  if (impuesto.codigoImpuestoOTRO !== undefined) {
    w.leaf("CodigoImpuestoOTRO", impuesto.codigoImpuestoOTRO);
  }
  if (impuesto.codigoTarifaIVA !== undefined) {
    w.leaf("CodigoTarifaIVA", impuesto.codigoTarifaIVA);
  }
  if (impuesto.tarifa !== undefined) w.leaf("Tarifa", impuesto.tarifa);
  if (impuesto.factorCalculoIVA !== undefined) {
    w.leaf("FactorCalculoIVA", impuesto.factorCalculoIVA);
  }
  if (impuesto.datosImpuestoEspecifico !== undefined) {
    buildDatosImpuestoEspecifico(w, impuesto.datosImpuestoEspecifico);
  }
  w.leaf("Monto", impuesto.monto);
  if (impuesto.exoneracion !== undefined) {
    buildExoneracion(w, impuesto.exoneracion);
  }
  w.close("Impuesto");
}

type SurtidoComponentInput = NonNullable<
  LineaDetalle["detalleSurtido"]
>["lineaDetalleSurtido"][number];

/**
 * DetalleSurtido/LineaDetalleSurtido. Derived component totals
 * (MontoTotalSurtido, SubTotalSurtido, BaseImponibleSurtido) come from the
 * calculator; everything else from the validated input component.
 */
function buildLineaDetalleSurtido(
  w: XmlWriter,
  input: SurtidoComponentInput,
  calculated: CalculatedSurtidoComponent,
): void {
  w.open("LineaDetalleSurtido");
  w.leaf("CodigoCABYSSurtido", input.codigoCABYSSurtido);
  for (const codigo of input.codigoComercialSurtido ?? []) {
    w.open("CodigoComercialSurtido");
    w.leaf("TipoSurtido", codigo.tipoSurtido);
    w.leaf("CodigoSurtido", codigo.codigoSurtido);
    w.close("CodigoComercialSurtido");
  }
  w.leaf("CantidadSurtido", input.cantidadSurtido);
  w.leaf("UnidadMedidaSurtido", input.unidadMedidaSurtido);
  if (input.unidadMedidaComercialSurtido !== undefined) {
    w.leaf("UnidadMedidaComercialSurtido", input.unidadMedidaComercialSurtido);
  }
  w.leaf("DetalleSurtido", input.detalleSurtido);
  w.leaf("PrecioUnitarioSurtido", input.precioUnitarioSurtido);
  w.leaf("MontoTotalSurtido", calculated.montoTotalSurtido);
  for (const descuento of input.descuentoSurtido ?? []) {
    w.open("DescuentoSurtido");
    w.leaf("MontoDescuentoSurtido", descuento.montoDescuentoSurtido);
    w.leaf("CodigoDescuentoSurtido", descuento.codigoDescuentoSurtido);
    if (descuento.descuentoSurtidoOtros !== undefined) {
      w.leaf("DescuentoSurtidoOtros", descuento.descuentoSurtidoOtros);
    }
    w.close("DescuentoSurtido");
  }
  w.leaf("SubTotalSurtido", calculated.subTotalSurtido);
  if (input.iVACobradoFabricaSurtido !== undefined) {
    w.leaf("IVACobradoFabricaSurtido", input.iVACobradoFabricaSurtido);
  }
  w.leaf("BaseImponibleSurtido", calculated.baseImponibleSurtido);
  for (const impuesto of input.impuestoSurtido) {
    w.open("ImpuestoSurtido");
    w.leaf("CodigoImpuestoSurtido", impuesto.codigoImpuestoSurtido);
    if (impuesto.codigoImpuestoOTROSurtido !== undefined) {
      w.leaf("CodigoImpuestoOTROSurtido", impuesto.codigoImpuestoOTROSurtido);
    }
    if (impuesto.codigoTarifaIVASurtido !== undefined) {
      w.leaf("CodigoTarifaIVASurtido", impuesto.codigoTarifaIVASurtido);
    }
    if (impuesto.tarifaSurtido !== undefined) {
      w.leaf("TarifaSurtido", impuesto.tarifaSurtido);
    }
    if (impuesto.datosImpuestoEspecificoSurtido !== undefined) {
      const d = impuesto.datosImpuestoEspecificoSurtido;
      w.open("DatosImpuestoEspecificoSurtido");
      w.leaf("CantidadUnidadMedidaSurtido", d.cantidadUnidadMedidaSurtido);
      if (d.porcentajeSurtido !== undefined) {
        w.leaf("PorcentajeSurtido", d.porcentajeSurtido);
      }
      if (d.proporcionSurtido !== undefined) {
        w.leaf("ProporcionSurtido", d.proporcionSurtido);
      }
      if (d.volumenUnidadConsumoSurtido !== undefined) {
        w.leaf("VolumenUnidadConsumoSurtido", d.volumenUnidadConsumoSurtido);
      }
      w.leaf("ImpuestoUnidadSurtido", d.impuestoUnidadSurtido);
      w.close("DatosImpuestoEspecificoSurtido");
    }
    w.leaf("MontoImpuestoSurtido", impuesto.montoImpuestoSurtido);
    w.close("ImpuestoSurtido");
  }
  w.close("LineaDetalleSurtido");
}

/**
 * LineaDetalle: full XSD sequence. Derived line totals come from the calculator;
 * identity/descriptive/code and caller-supplied monetary fields from the input.
 */
function buildLineaDetalle(
  w: XmlWriter,
  input: LineaDetalle,
  calculated: CalculatedLine,
): void {
  w.open("LineaDetalle");
  w.leaf("NumeroLinea", String(input.numeroLinea));
  w.leaf("CodigoCABYS", input.codigoCABYS);
  for (const codigo of input.codigoComercial ?? []) {
    buildCodigoComercial(w, codigo);
  }
  w.leaf("Cantidad", input.cantidad);
  w.leaf("UnidadMedida", input.unidadMedida);
  if (input.tipoTransaccion !== undefined) {
    w.leaf("TipoTransaccion", input.tipoTransaccion);
  }
  if (input.unidadMedidaComercial !== undefined) {
    w.leaf("UnidadMedidaComercial", input.unidadMedidaComercial);
  }
  w.leaf("Detalle", input.detalle);
  for (const vin of input.numeroVINoSerie ?? []) {
    w.leaf("NumeroVINoSerie", vin);
  }
  if (input.registroMedicamento !== undefined) {
    w.leaf("RegistroMedicamento", input.registroMedicamento);
  }
  if (input.formaFarmaceutica !== undefined) {
    w.leaf("FormaFarmaceutica", input.formaFarmaceutica);
  }
  if (input.detalleSurtido !== undefined) {
    const components = calculated.surtido ?? [];
    w.open("DetalleSurtido");
    input.detalleSurtido.lineaDetalleSurtido.forEach((component, index) => {
      const calc = components[index];
      if (calc === undefined) {
        throw new Error(
          `calculated surtido component missing for line ${input.numeroLinea} index ${index}`,
        );
      }
      buildLineaDetalleSurtido(w, component, calc);
    });
    w.close("DetalleSurtido");
  }
  w.leaf("PrecioUnitario", input.precioUnitario);
  w.leaf("MontoTotal", calculated.montoTotal);
  for (const descuento of input.descuento ?? []) {
    buildDescuento(w, descuento);
  }
  w.leaf("SubTotal", calculated.subTotal);
  if (input.iVACobradoFabrica !== undefined) {
    w.leaf("IVACobradoFabrica", input.iVACobradoFabrica);
  }
  w.leaf("BaseImponible", calculated.baseImponible);
  for (const impuesto of input.impuesto) {
    buildImpuesto(w, impuesto);
  }
  w.leaf("ImpuestoAsumidoEmisorFabrica", calculated.impuestoAsumidoEmisorFabrica);
  w.leaf("ImpuestoNeto", calculated.impuestoNeto);
  w.leaf("MontoTotalLinea", calculated.montoTotalLinea);
  w.close("LineaDetalle");
}

// ---------------------------------------------------------------------------
// OtrosCargos
// ---------------------------------------------------------------------------

/**
 * OtrosCargosType: TipoDocumentoOC, TipoDocumentoOTROS?, IdentificacionTercero?,
 * NombreTercero?, Detalle, PorcentajeOC?, MontoCargo.
 */
function buildOtrosCargos(w: XmlWriter, cargo: OtrosCargos): void {
  w.open("OtrosCargos");
  w.leaf("TipoDocumentoOC", cargo.tipoDocumentoOC);
  if (cargo.tipoDocumentoOTROS !== undefined) {
    w.leaf("TipoDocumentoOTROS", cargo.tipoDocumentoOTROS);
  }
  if (cargo.identificacionTercero !== undefined) {
    buildIdentificacion(w, "IdentificacionTercero", cargo.identificacionTercero);
  }
  if (cargo.nombreTercero !== undefined) {
    w.leaf("NombreTercero", cargo.nombreTercero);
  }
  w.leaf("Detalle", cargo.detalle);
  if (cargo.porcentajeOC !== undefined) w.leaf("PorcentajeOC", cargo.porcentajeOC);
  w.leaf("MontoCargo", cargo.montoCargo);
  w.close("OtrosCargos");
}

// ---------------------------------------------------------------------------
// ResumenFactura (authoritative: the calculated resumen)
// ---------------------------------------------------------------------------

/**
 * ResumenFactura in full XSD sequence order. Every value comes from the
 * calculator's authoritative `CalculatedResumen`. The optional scalar totals are
 * always present as canonical strings there (zeros included) and are emitted as
 * such; the array/optional children (TotalDesgloseImpuesto, MedioPago) are
 * emitted when present.
 */
function buildResumenFactura(w: XmlWriter, resumen: CalculatedResumen): void {
  w.open("ResumenFactura");

  w.open("CodigoTipoMoneda");
  w.leaf("CodigoMoneda", resumen.codigoTipoMoneda.codigoMoneda);
  w.leaf("TipoCambio", resumen.codigoTipoMoneda.tipoCambio);
  w.close("CodigoTipoMoneda");

  w.leaf("TotalServGravados", resumen.totalServGravados);
  w.leaf("TotalServExentos", resumen.totalServExentos);
  w.leaf("TotalServExonerado", resumen.totalServExonerado);
  w.leaf("TotalServNoSujeto", resumen.totalServNoSujeto);
  w.leaf("TotalMercanciasGravadas", resumen.totalMercanciasGravadas);
  w.leaf("TotalMercanciasExentas", resumen.totalMercanciasExentas);
  w.leaf("TotalMercExonerada", resumen.totalMercExonerada);
  w.leaf("TotalMercNoSujeta", resumen.totalMercNoSujeta);
  w.leaf("TotalGravado", resumen.totalGravado);
  w.leaf("TotalExento", resumen.totalExento);
  w.leaf("TotalExonerado", resumen.totalExonerado);
  w.leaf("TotalNoSujeto", resumen.totalNoSujeto);
  w.leaf("TotalVenta", resumen.totalVenta);
  w.leaf("TotalDescuentos", resumen.totalDescuentos);
  w.leaf("TotalVentaNeta", resumen.totalVentaNeta);

  for (const desglose of resumen.totalDesgloseImpuesto) {
    w.open("TotalDesgloseImpuesto");
    w.leaf("Codigo", desglose.codigo);
    if (desglose.codigoTarifaIVA !== undefined) {
      w.leaf("CodigoTarifaIVA", desglose.codigoTarifaIVA);
    }
    w.leaf("TotalMontoImpuesto", desglose.totalMontoImpuesto);
    w.close("TotalDesgloseImpuesto");
  }

  w.leaf("TotalImpuesto", resumen.totalImpuesto);
  w.leaf("TotalImpAsumEmisorFabrica", resumen.totalImpAsumEmisorFabrica);
  w.leaf("TotalIVADevuelto", resumen.totalIVADevuelto);
  w.leaf("TotalOtrosCargos", resumen.totalOtrosCargos);

  for (const medio of resumen.medioPago ?? []) {
    w.open("MedioPago");
    if (medio.tipoMedioPago !== undefined) {
      w.leaf("TipoMedioPago", medio.tipoMedioPago);
    }
    if (medio.medioPagoOtros !== undefined) {
      w.leaf("MedioPagoOtros", medio.medioPagoOtros);
    }
    if (medio.totalMedioPago !== undefined) {
      w.leaf("TotalMedioPago", medio.totalMedioPago);
    }
    w.close("MedioPago");
  }

  w.leaf("TotalComprobante", resumen.totalComprobante);
  w.close("ResumenFactura");
}

// ---------------------------------------------------------------------------
// InformacionReferencia / Otros
// ---------------------------------------------------------------------------

/**
 * InformacionReferencia: TipoDocIR, TipoDocRefOTRO?, Numero?, FechaEmisionIR,
 * Codigo?, CodigoReferenciaOTRO?, Razon?.
 */
function buildInformacionReferencia(
  w: XmlWriter,
  ref: InformacionReferencia,
): void {
  w.open("InformacionReferencia");
  w.leaf("TipoDocIR", ref.tipoDocIR);
  if (ref.tipoDocRefOTRO !== undefined) {
    w.leaf("TipoDocRefOTRO", ref.tipoDocRefOTRO);
  }
  if (ref.numero !== undefined) w.leaf("Numero", ref.numero);
  w.leaf("FechaEmisionIR", ref.fechaEmisionIR);
  if (ref.codigo !== undefined) w.leaf("Codigo", ref.codigo);
  if (ref.codigoReferenciaOTRO !== undefined) {
    w.leaf("CodigoReferenciaOTRO", ref.codigoReferenciaOTRO);
  }
  if (ref.razon !== undefined) w.leaf("Razon", ref.razon);
  w.close("InformacionReferencia");
}

/**
 * Otros: OtroTexto* / OtroContenido*. Each is `restrictedString` (max 500 chars)
 * simple content with an optional `codigo` attribute.
 */
function buildOtros(w: XmlWriter, otros: Otros): void {
  w.open("Otros");
  for (const texto of otros.otroTexto ?? []) {
    const attrs: Array<[string, string]> =
      texto.codigo !== undefined ? [["codigo", texto.codigo]] : [];
    w.leaf("OtroTexto", texto.valor, attrs);
  }
  for (const contenido of otros.otroContenido ?? []) {
    const attrs: Array<[string, string]> =
      contenido.codigo !== undefined ? [["codigo", contenido.codigo]] : [];
    w.leaf("OtroContenido", contenido.valor, attrs);
  }
  w.close("Otros");
}

// ---------------------------------------------------------------------------
// Root
// ---------------------------------------------------------------------------

/**
 * Render the unsigned FE v4.4 `FacturaElectronica` document.
 *
 * @param input      The validated caller input.
 * @param calculated The authoritative calculated totals, produced by
 *                   `calculateInvoice(input)`.
 * @returns The XML document as a UTF-8 string, with an XML declaration and the
 *          FE target namespace as the default namespace. No `ds:Signature` is
 *          emitted — signing happens downstream.
 */
/**
 * Root element and default namespace per document type. The four v4.4 sale
 * documents share one child vocabulary -- their XSDs declare the same
 * complexTypes -- and differ only in the envelope and in which children are
 * optional, so one body renders all of them. Types join this map together
 * with their validator entry in `xml-validator.ts`.
 */
export const ELECTRONIC_DOCUMENT_ROOTS = {
  FE: { root: "FacturaElectronica", namespace: "https://cdn.comprobanteselectronicos.go.cr/xml-schemas/v4.4/facturaElectronica" },
  TE: { root: "TiqueteElectronico", namespace: "https://cdn.comprobanteselectronicos.go.cr/xml-schemas/v4.4/tiqueteElectronico" },
  NC: { root: "NotaCreditoElectronica", namespace: "https://cdn.comprobanteselectronicos.go.cr/xml-schemas/v4.4/notaCreditoElectronica" },
  ND: { root: "NotaDebitoElectronica", namespace: "https://cdn.comprobanteselectronicos.go.cr/xml-schemas/v4.4/notaDebitoElectronica" },
} as const;

export type RenderableDocumentType = keyof typeof ELECTRONIC_DOCUMENT_ROOTS;

/**
 * The two elements `TiqueteElectronico_V4.4.xsd` does not declare AT ALL --
 * not "optional", absent. Every other cross-type difference is a relaxation
 * (`Receptor`, `CodigoActividadEmisor` and `CodigoCABYS` merely become
 * optional), which the existing conditionals already render correctly; these
 * two are the only ones where carrying a value forward would produce a
 * schema-invalid document.
 *
 * They are REFUSED rather than dropped. Silently discarding a field a caller
 * supplied is how a document ends up meaning something its issuer did not
 * intend, and the whole point of validating before signing is to never let
 * that reach Hacienda. `assertTiqueteIsIssuable` in `invoices/service.ts`
 * refuses the same two at the door, before a consecutive is consumed; this
 * check is the defence-in-depth copy that runs against the frozen snapshot.
 */
function assertNoElementsAbsentFromSchema(
  documentType: RenderableDocumentType,
  input: ElectronicInvoiceV44Input,
): void {
  if (documentType !== "TE") return;
  if (input.codigoActividadReceptor !== undefined) {
    throw new Error(
      "a TiqueteElectronico cannot carry CodigoActividadReceptor: its schema declares no such element",
    );
  }
  const withTipo = (input.detalleServicio?.lineaDetalle ?? []).find(
    (line) => line.tipoTransaccion !== undefined,
  );
  if (withTipo !== undefined) {
    throw new Error(
      `a TiqueteElectronico cannot carry TipoTransaccion (line ${withTipo.numeroLinea}): its schema declares no such element`,
    );
  }
}

/**
 * Render the unsigned v4.4 document for any type in the roots map. Optional
 * nodes (`CodigoActividadEmisor`, `CodigoActividadReceptor`, `Receptor`,
 * `TipoTransaccion`) are emitted whenever present, which is what lets one
 * body serve every type; the two the Tiquete schema omits outright are
 * refused above rather than rendered.
 */
export function generateElectronicDocumentXml(
  documentType: RenderableDocumentType,
  input: ElectronicInvoiceV44Input,
  calculated: CalculatedElectronicInvoiceV44,
): string {
  const envelope = ELECTRONIC_DOCUMENT_ROOTS[documentType];
  if (envelope === undefined) {
    // Defence in depth: `assertIssuable` keeps ungeneratable types out of the
    // pipeline, so landing here is a bug -- fail loudly rather than emit a
    // document with a nameless root.
    throw new Error(
      `no v4.4 root element maps document type '${documentType}'; it cannot be generated yet`,
    );
  }
  assertNoElementsAbsentFromSchema(documentType, input);
  const { root, namespace } = envelope;
  const w = new XmlWriter();
  w.open(root, [["xmlns", namespace]]);

  w.leaf("Clave", input.clave);
  w.leaf("ProveedorSistemas", input.proveedorSistemas);
  if (input.codigoActividadEmisor !== undefined) {
    w.leaf("CodigoActividadEmisor", input.codigoActividadEmisor);
  }
  if (input.codigoActividadReceptor !== undefined) {
    w.leaf("CodigoActividadReceptor", input.codigoActividadReceptor);
  }
  w.leaf("NumeroConsecutivo", input.numeroConsecutivo);
  w.leaf("FechaEmision", input.fechaEmision);
  buildEmisor(w, input.emisor);
  if (input.receptor !== undefined) {
    buildReceptor(w, input.receptor);
  }
  w.leaf("CondicionVenta", input.condicionVenta);
  if (input.condicionVentaOtros !== undefined) {
    w.leaf("CondicionVentaOtros", input.condicionVentaOtros);
  }
  if (input.plazoCredito !== undefined) {
    w.leaf("PlazoCredito", String(input.plazoCredito));
  }

  if (input.detalleServicio !== undefined) {
    w.open("DetalleServicio");
    input.detalleServicio.lineaDetalle.forEach((line, index) => {
      const calc = calculated.lines[index];
      if (calc === undefined) {
        throw new Error(
          `calculated line missing for detail index ${index} (numeroLinea ${line.numeroLinea})`,
        );
      }
      buildLineaDetalle(w, line, calc);
    });
    w.close("DetalleServicio");
  }

  for (const cargo of input.otrosCargos ?? []) {
    buildOtrosCargos(w, cargo);
  }

  buildResumenFactura(w, calculated.resumen);

  for (const ref of input.informacionReferencia ?? []) {
    buildInformacionReferencia(w, ref);
  }

  if (input.otros !== undefined) {
    buildOtros(w, input.otros);
  }

  // NOTE: ds:Signature is intentionally NOT emitted here. The enveloped
  // XAdES signature is appended by the signing stage.

  w.close(root);

  return `<?xml version="1.0" encoding="UTF-8"?>\n${w.toString()}`;
}

export function generateFacturaElectronicaXml(
  input: ElectronicInvoiceV44Input,
  calculated: CalculatedElectronicInvoiceV44,
): string {
  return generateElectronicDocumentXml("FE", input, calculated);
}
