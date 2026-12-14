---
title: Emisores
description: Referencia de los endpoints de emisores del motor, con un ejemplo en curl para cada uno.
---

# Emisores

Los ejemplos asumen un motor local en `http://127.0.0.1:3000` y una llave en `TIMBRE_API_KEY` (en desarrollo, `export TIMBRE_API_KEY=timbre-local-development-key`). Los cuerpos muestran la forma de la solicitud con valores de relleno: reemplazalos por los de tu venta.

## POST /core/v1/issuers

Onboard an issuer profile with its signing certificate

### Cuerpo

Esquema `OnboardIssuerProfileRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `identification` | string | sí | Issuer's Hacienda identification number (cedula fisica or juridica). |
| `tradeName` | string | sí | Commercial trade name displayed on issued documents. |
| `taxRegime` | "normal" \| "simplificado" \| "zona_franca" | no | The issuer's Hacienda tax regime. Defaults to `normal` when omitted. |
| `certificateBase64` | string | sí | Base64-encoded contents of the issuer's PKCS#12 (.p12) certificate file. |
| `certificatePassword` | string | sí | Password protecting the PKCS#12 certificate. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 201 | The issuer profile was created. | `IssuerProfileResponse` |
| 400 | The request payload or certificate is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 409 | This account already has an issuer profile. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/issuers" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
  "identification": "3101123456",
  "tradeName": "Empresa de Prueba S.A.",
  "certificateBase64": "string",
  "certificatePassword": "string"
}'
```

## GET /core/v1/issuers

Retrieve the calling account's issuer profile

Serves a DEACTIVATED taxpayer exactly like an active one, deliberately: a deactivated profile has to stay reachable so it can be named to PUT /{issuerId}/active and brought back. Read the active field rather than assuming a profile that was returned can file -- an inactive taxpayer is refused at issuance, and it does not count against the account's maxIssuers allowance. This route answers for a single-issuer account; when the account holds several and none is named it refuses with issuer_id_required, and GET /list is how a caller discovers which exist.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The issuer profile. | `IssuerProfileResponse` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile exists for this account. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/issuers" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## GET /core/v1/issuers/list

List every issuer the account holds

A sibling of GET / -- that route is published in the customer-facing OpenAPI document and promises exactly one profile, so it cannot be widened. This route answers the account's full collection instead, with an empty array (not a 404) when the account holds none. It also reports maxIssuers, the account's stored allowance, so a caller can show the collection against its ceiling without keeping a copy that the control plane can silently outdate. Each issuer reports hasTerminal, hasCredentials and credentialStatus: terminals are shared across environments, credentials are not, so both credential fields are answered for the environment query parameter (sandbox when omitted). hasCredentials says a credential is stored; credentialStatus says what Hacienda last said about it, and only its 'rejected' state should block a taxpayer from filing. Every issuer the account holds is listed, deactivated ones included, each with its active flag: a deactivated taxpayer stops counting against maxIssuers but keeps everything it had, and has to stay findable to be brought back with PUT /{issuerId}/active.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `environment` | query | no | "sandbox" \| "production" | Which environment hasCredentials and credentialStatus are reported for. Optional, and defaults to sandbox, so a caller written against the earlier shape keeps the answer it already had. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The account's issuers and the allowance bounding them. | `IssuersResponse` |
| 401 | Bearer authentication failed. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/issuers/list" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## PUT /core/v1/issuers/certificate

Rotate the issuer's signing certificate

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Cuerpo

Esquema `UploadCertificateRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `certificateBase64` | string | sí | Base64-encoded contents of the issuer's PKCS#12 (.p12) certificate file. |
| `certificatePassword` | string | sí |  |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The certificate was replaced. | `IssuerProfileResponse` |
| 400 | The request payload or certificate is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile exists for this account. | `ApiError` |
| 422 | The authenticated project key is not a production key. | `ApiError` |

### Ejemplo

```bash
curl -X PUT "http://127.0.0.1:3000/core/v1/issuers/certificate" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
  "certificateBase64": "string",
  "certificatePassword": "string"
}'
```

## PUT /core/v1/issuers/tax-regime

Replace the issuer's tax regime

Entering or leaving régimen simplificado is an ordinary event, not a re-registration. The replacement is stamped with its change time (taxRegimeUpdatedAt); past documents keep the regime their frozen provenance recorded.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Cuerpo

Esquema `UpdateTaxRegimeRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `taxRegime` | "normal" \| "simplificado" \| "zona_franca" | sí | Replacement regime. Drives every future invoice's derivation; past documents keep the regime their frozen provenance recorded. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The regime was replaced. | `IssuerProfileResponse` |
| 400 | The request payload is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile exists for this account. | `ApiError` |
| 422 | The authenticated project key is not a production key. | `ApiError` |

### Ejemplo

```bash
curl -X PUT "http://127.0.0.1:3000/core/v1/issuers/tax-regime" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
  "taxRegime": "normal"
}'
```

## PUT /core/v1/issuers/{issuerId}/active

Deactivate a taxpayer, or bring one back

Deactivating is a state change and nothing else: the profile, its branches, its terminals and -- above all -- its numbering sequences are kept, because consecutive numbering is legally gapless and a reactivated taxpayer must resume where it stopped, not restart at 1. A deactivated taxpayer cannot file and stops counting against the account's maxIssuers allowance, which is what lets a vendor whose client left free the slot that client occupied. It stays in GET /list, reported with active: false, so it can be found and brought back. Reactivating re-checks the allowance exactly as onboarding does and is refused with issuer_limit_reached when the freed slot has since been taken.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `issuerId` | path | sí | string (uuid) | UUID of the taxpayer to deactivate or reactivate. Required: this route changes whether a taxpayer can file, so it never acts on a guessed one. |

### Cuerpo

Esquema `SetIssuerActiveRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `active` | boolean | sí | False deactivates the taxpayer: it can no longer file, and it stops counting against the account's maxIssuers allowance. True reactivates it, which re-checks that allowance and is refused with issuer_limit_reached when the freed slot has since been taken. Nothing is ever deleted, so numbering resumes where it stopped. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The taxpayer's new state. | `IssuerProfileResponse` |
| 400 | The request payload or the issuer id is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No such issuer profile exists for this account. | `ApiError` |
| 409 | Reactivating would exceed the account's issuer allowance; deactivate another taxpayer first. | `ApiError` |
| 422 | The authenticated project key is not a production key. | `ApiError` |

### Ejemplo

```bash
curl -X PUT "http://127.0.0.1:3000/core/v1/issuers/$ISSUER_ID/active" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
  "active": false
}'
```

## POST /core/v1/issuers/activities

Register an economic activity for the issuer

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Cuerpo

Esquema `CreateActivityRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `code` | string | sí | Hacienda economic activity code. |
| `name` | string | sí |  |
| `isDefault` | boolean | no |  |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 201 | The activity was registered. | `ActivityResponse` |
| 400 | The request payload is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile exists for this account. | `ApiError` |
| 409 | This activity code is already registered for the issuer. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/issuers/activities" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
  "code": "620100",
  "name": "string"
}'
```

## GET /core/v1/issuers/activities

List the issuer's registered economic activities

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The issuer's registered activities. | `ActivityResponse[]` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile exists for this account. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/issuers/activities" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## PUT /core/v1/issuers/environments/{environment}/credentials

Set the Hacienda credentials for one environment

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `environment` | path | sí | "sandbox" \| "production" | Hacienda submission environment. |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Cuerpo

Esquema `SetEnvironmentCredentialRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `haciendaUsername` | string | sí |  |
| `haciendaPassword` | string | sí |  |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The environment credentials were stored. | `EnvironmentCredentialResponse` |
| 400 | The request payload is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile exists for this account. | `ApiError` |
| 422 | The path environment does not match the authenticated project's environment. | `ApiError` |

### Ejemplo

```bash
curl -X PUT "http://127.0.0.1:3000/core/v1/issuers/environments/sandbox/credentials" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
  "haciendaUsername": "string",
  "haciendaPassword": "string"
}'
```

## GET /core/v1/issuers/environments/{environment}/credentials

Report whether Hacienda credentials are configured for one environment

Never the credential itself -- see `EnvironmentCredentialState`. Reports whether this environment has credentials configured and, to recognise a typo, the username; the password is sealed at rest and no screen needs it opened.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `environment` | path | sí | "sandbox" \| "production" | Hacienda submission environment. |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The environment's credential state. | `EnvironmentCredentialState` |
| 400 | The environment path parameter is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile exists for this account. | `ApiError` |
| 422 | The path environment does not match the authenticated project's environment. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/issuers/environments/sandbox/credentials" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## POST /core/v1/issuers/branches

Register a branch (sucursal) for the issuer

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Cuerpo

Esquema `CreateBranchRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `code` | string | sí | Hacienda branch (sucursal) code. |
| `name` | string | sí |  |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 201 | The branch was registered. | `BranchResponse` |
| 400 | The request payload is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile exists for this account. | `ApiError` |
| 409 | This branch code is already registered for the issuer. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/issuers/branches" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
  "code": "001",
  "name": "string"
}'
```

## GET /core/v1/issuers/branches

List the issuer's registered branches

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The issuer's registered branches. | `BranchesResponse` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile exists for this account. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/issuers/branches" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## POST /core/v1/issuers/branches/{branchId}/terminals

Register a terminal (punto de venta) under a branch

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `branchId` | path | sí | string (uuid) | UUID of the branch the terminal belongs to. |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Cuerpo

Esquema `CreateTerminalRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `code` | string | sí | Hacienda terminal (punto de venta) code. |
| `name` | string | sí |  |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 201 | The terminal was registered. | `TerminalResponse` |
| 400 | The request payload is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile or branch exists for this account. | `ApiError` |
| 409 | This terminal code is already registered for the branch. | `ApiError` |

### Ejemplo

```bash
curl -X POST "http://127.0.0.1:3000/core/v1/issuers/branches/$BRANCH_ID/terminals" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{
  "code": "01",
  "name": "string"
}'
```

## GET /core/v1/issuers/branches/{branchId}/terminals

List a branch's registered terminals

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `branchId` | path | sí | string (uuid) | UUID of the branch to list terminals for. |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The branch's registered terminals. | `TerminalsResponse` |
| 400 | The branch id path parameter is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile or branch exists for this account. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/issuers/branches/$BRANCH_ID/terminals" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## GET /core/v1/issuers/branding

Read the issuer's branding, without the logo bytes

Reports whether a logo is set (`logoSha256`, `logoContentType`) without serving its bytes, so a panel can check on every page load without downloading an image each time.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The issuer's branding. | `IssuerBrandingResponse` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile exists for this account. | `ApiError` |

### Ejemplo

```bash
curl -X GET "http://127.0.0.1:3000/core/v1/issuers/branding" \
  -H "Authorization: Bearer $TIMBRE_API_KEY"
```

## PUT /core/v1/issuers/branding

Replace the issuer's branding

Fields omitted from the body keep their previously stored value. A logo is validated from its decoded bytes, never from a claimed content-type, and refused before anything is written.

### Parámetros

| Nombre | En | Requerido | Tipo | Descripción |
| --- | --- | --- | --- | --- |
| `issuerId` | query | no | string (uuid) | Which issuer to act on. Omit when the account holds exactly one; required when it holds several. |

### Cuerpo

Esquema `PutBrandingRequest`, `application/json`.

| Campo | Tipo | Requerido | Descripción |
| --- | --- | --- | --- |
| `logoBase64` | string,null | no | Base64-encoded logo image, PNG or JPEG (max 512 KB). The format is established from the decoded bytes, not this field's name. Send null to remove the stored logo; omit to keep it. |
| `accentColor` | string,null | no | Brand accent colour, #RRGGBB. Null clears it. |
| `contactPhone` | string,null | no |  |
| `contactEmail` | string,null | no |  |
| `contactWebsite` | string,null | no |  |
| `headerStyle` | "band" \| "minimal" \| null | no | `band`: a solid accent band across the top of the page. `minimal`: a hairline in the accent colour. Null restores the default, `band`. |
| `logoPosition` | "left" \| "center" \| null | no | Where the logo sits: beside the issuer's name, or centred above it. Null restores the default, `left`. |
| `footerNote` | string,null | no | A closing line printed above the fiscal information, e.g. a thank-you. Not part of the signed document. |
| `paymentInstructions` | string,null | no | How to pay, printed in a box of its own: IBAN accounts, a SINPE Móvil number. Not part of the signed document. |
| `showLineCodes` | boolean | no | Whether the line table carries a CAByS column. Off by default: the code is then printed small under each description instead. |
| `qrEnabled` | boolean | no | Whether the representation carries a QR code of the clave in its lower right. Off by default: MH-DGT-RES-0027-2024's Transitorio III suspends the QR requirement until the DGT announces it. |

### Respuestas

| Código | Descripción | Esquema |
| --- | --- | --- |
| 200 | The branding was stored. | `IssuerBrandingResponse` |
| 400 | The request payload is invalid. | `ValidationApiError` |
| 401 | Bearer authentication failed. | `ApiError` |
| 404 | No issuer profile exists for this account. | `ApiError` |
| 422 | The logo or the accent colour is invalid. | `ApiError` |

### Ejemplo

```bash
curl -X PUT "http://127.0.0.1:3000/core/v1/issuers/branding" \
  -H "Authorization: Bearer $TIMBRE_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{}'
```
