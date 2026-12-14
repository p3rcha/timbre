---
title: Facturas
description: Referencia de los endpoints de facturas del motor, con un ejemplo en curl para cada uno.
---

# Facturas

Los ejemplos asumen un motor local en `http://127.0.0.1:3000` y una llave en `TIMBRE_API_KEY` (en desarrollo, `export TIMBRE_API_KEY=timbre-local-development-key`). Los cuerpos muestran la forma de la solicitud con valores de relleno: reemplazalos por los de tu venta.

## POST /core/v1/invoices

Create an electronic invoice (draft or create-and-finalize)

The caller describes a SALE; Timbre decides its tax. Each line carries only what the server cannot know (`cabys`, `quantity`, `unitPrice`, unit of measure, discounts, commercial codes), and the CAByS catalog in force at the emission date, the issuer's tax regime and any buyer exoneration produce the `Impuesto` block, the goods-vs-services split and every monetary total. Supplying a tax or derived monetary field is refused with `tax_supplied_by_caller` -- there is no override. `POST /core/v1/quotes` runs the identical derivation with no fiscal side effects, which is the way to see the tax before committing to a fiscal number.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `Idempotency-Key` | header | no | string (uuid) | Optional UUID making invoice creation idempotent within the project. |

### Cuerpo

Esquema `CreateInvoiceRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `issuerId` | string (uuid) | sí | Issuer profile that owns this invoice. |
| `environment` | "sandbox" \| "production" | no | Optional environment assertion. When present it must equal the project's fixed environment; a mismatch is rejected. |
| `branchCode` | string | sí | Numbering branch (sucursal) code, 1-3 digits. |
| `terminalCode` | string | sí | Numbering terminal (punto de venta) code, 1-5 digits. |
| `documentType` | IssuableDocumentType | no | Document type to issue. FE (Factura Electronica), TE (Tiquete Electronico -- its schema declares no codigoActividadReceptor and no line transactionType, so either is refused), NC (Nota de Credito) and ND (Nota de Debito). Both notes require at least one informacionReferencia entry whose numero is the 50-character clave of the document being corrected. |
| `finalize` | boolean | no | When true, the invoice is created, numbered, frozen, and enqueued in one call. When false (default) a mutable draft is created. |
| `invoice` | SaleInvoice | sí |  |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | An idempotent replay returned the existing invoice. | `InvoiceResponse` |
| 201 | The invoice (draft or finalized) was created. | `InvoiceResponse` |
| 400 | The request payload or idempotency key is invalid, including `exoneration_authorization_malformed` -- a value that could not be an authorization number at all, so no lookup was attempted. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | The issuer is not available to this project. | `ApiError` |
| 409 | Idempotency conflict, numbering conflict, or exhausted sequence. | `ApiError` |
| 422 | The invoice is refused, and no consecutive was consumed: a compliance rule (environment, receiver, `expected_total_mismatch`) or a tax rule -- `cabys_unknown`, `cabys_withdrawn`, `tariff_ambiguous`, `tax_supplied_by_caller`, `regime_unsupported`, `exoneration_not_found`, `exoneration_expired`, `exoneration_cabys_not_covered`, `exoneration_unavailable`. | `ApiError` |
| 503 | `catalog_unavailable`: no CAByS catalog version is effective on the emission date, so no tax can be derived. Nothing was written. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/invoices" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
  "issuerId": "22222222-2222-4222-8222-222222222222",
  "branchCode": "001",
  "terminalCode": "00001",
  "invoice": {
    "proveedorSistemas": "string",
    "codigoActividadEmisor": "string",
    "emisor": {
      "nombre": "string",
      "identificacion": {
        "tipo": "01",
        "numero": "string"
      },
      "ubicacion": {
        "provincia": "string",
        "canton": "string",
        "distrito": "string",
        "otrasSenas": "string"
      },
      "correoElectronico": [
        "string"
      ]
    },
    "condicionVenta": "10",
    "lines": [
      {
        "lineNumber": 1,
        "cabys": "string",
        "detail": "string",
        "quantity": "string",
        "unitOfMeasure": "1",
        "unitPrice": "string"
      }
    ]
  }
}'
```

## POST /core/v1/invoices/{id}/finalize

Finalize a draft invoice (number, freeze, enqueue)

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `id` | path | sí | string (uuid) | UUID of the electronic invoice. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The draft was finalized and enqueued. | `InvoiceResponse` |
| 400 | The invoice id path parameter is invalid. | `ApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | The invoice does not exist for this project. | `ApiError` |
| 409 | The invoice is not a draft, or a numbering conflict occurred. | `ApiError` |
| 422 | Finalization is refused, and no consecutive was consumed: a compliance rule, a tax rule (the same codes the create endpoint lists), or `draft_predates_derivation` -- a draft written before Timbre derived tax server-side, whose tax cannot be re-derived from what it recorded. | `ApiError` |
| 503 | `catalog_unavailable`: no CAByS catalog version is effective on the emission date. The draft is untouched and can be finalized later. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/invoices/$ID/finalize" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## GET /core/v1/invoices/{id}

Retrieve an electronic invoice

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `id` | path | sí | string (uuid) | UUID of the electronic invoice. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The requested invoice. | `InvoiceResponse` |
| 400 | The invoice id path parameter is invalid. | `ApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | The invoice does not exist for this project. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/invoices/$ID" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## GET /core/v1/invoices/{id}/provenance

Read the frozen tax provenance of an invoice

Why every line was taxed the way it was -- rule, confidence and catalog version per line, exactly as derivation recorded them at finalization. The catalog moves; this snapshot does not, which is what makes it useful for auditing a PAST invoice. Null catalog version on invoices issued before derivation existed.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `id` | path | sí | string (uuid) | UUID of the electronic invoice. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The invoice's frozen derivation record. | `InvoiceProvenanceResponse` |
| 400 | The invoice id path parameter is invalid. | `ApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | The invoice does not exist for this project. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/invoices/$ID/provenance" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## GET /core/v1/invoices/{id}/events

List an invoice's append-only lifecycle events

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `id` | path | sí | string (uuid) | UUID of the electronic invoice. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The invoice's lifecycle events. | `InvoiceEventsResponse` |
| 400 | The invoice id path parameter is invalid. | `ApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | The invoice does not exist for this project. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/invoices/$ID/events" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## GET /core/v1/invoices/{id}/artifacts/{artifactType}

Download a stored fiscal artifact

Returns the artifact's exact stored bytes. `ETag` carries the SHA-256 recorded when the artifact was written, so a caller can verify it received the same document Timbre signed and submitted. Every download appends an `artifact_downloaded` event to the invoice's audit log.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `id` | path | sí | string (uuid) | UUID of the electronic invoice. |
| `artifactType` | path | sí | "generated_xml" \| "signed_xml" \| "hacienda_response_xml" \| "representation_pdf" | Which fiscal artifact to download: the generated (unsigned) FE XML, the XAdES-signed XML that was submitted, Hacienda's own signed response, or the printable PDF representation of an accepted document. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The artifact's exact stored bytes. XML for the three fiscal documents, PDF for the representation. | `string` |
| 400 | The invoice id or artifact type path parameter is invalid. | `ApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 403 | `representation_not_enabled`: the PDF was requested and the account did not include PDFs when the document was accepted. Waiting will not produce it. | `ApiError` |
| 404 | The invoice does not exist for this project, or has not produced that artifact yet. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/invoices/$ID/artifacts/generated_xml" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## POST /core/v1/invoices/{id}/retry

Re-enqueue a finalized invoice that is not yet queued

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `id` | path | sí | string (uuid) | UUID of the electronic invoice. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The invoice was (re-)enqueued. | `InvoiceResponse` |
| 400 | The invoice id path parameter is invalid. | `ApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | The invoice does not exist for this project. | `ApiError` |
| 409 | The invoice is not in a retryable state. | `ApiError` |
| 503 | The invoice is finalized but could not be enqueued. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/invoices/$ID/retry" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```
