---
title: Manifiesto de fuentes de la FE v4.4 de Hacienda
description: De dónde salió cada artefacto vendorizado, cuándo se obtuvo y su huella.
---

# Manifiesto de fuentes de la FE v4.4 de Hacienda

Obtenido: 2026-07-19 (America/Costa_Rica). Reverificado contra las fuentes en vivo
el 2026-08-22: el PDF de Anexos coincidió exactamente con su huella fijada, y la
página de la API de recepción había cambiado de bytes con contenido de texto
idéntico (ambos registrados por artefacto en
`services/core/resources/hacienda/v4.4/manifest.json`).

## Política de autoridad

Timbre trata los documentos servidos desde `hacienda.go.cr` como el conjunto autoritativo de fuentes fiscales. El anexo técnico rige las reglas de negocio, los XSD rigen la estructura del XML, la página de la API rige el transporte de recepción, y avisos oficiales posteriores pueden modificar el comportamiento operativo. Cuando estas fuentes entran en conflicto, la implementación queda bloqueada para el comportamiento afectado hasta que Hacienda publique una corrección o aclaración; el conflicto no se resuelve adivinando.

El inventario legible por máquina y los hashes están en `services/core/resources/hacienda/v4.4/manifest.json`. Los enlaces de los XSD de abajo figuraban en el documento índice de la v4.4 de Hacienda (`https://www.hacienda.go.cr/docs/Anexosyestructuras.pdf`) y se descargaron directamente de Hacienda. Esto establece directamente su origen oficial.

## Fuentes normativas y operativas

| Fuente | Función | SHA-256 |
|---|---|---|
| [Anexos y Estructuras v4.4](https://www.hacienda.go.cr/docs/ANEXOS_Y_ESTRUCTURAS_V4.4.pdf) — `Bitácora de Ajustes al 22/04/2026` | Reglas normativas de campos, tablas de códigos, condicionales y cálculo. La versión 4.4 rige desde 2025-09-01. | `6e093226b29b38c5c8de825f70c1b1cb8ed81e2f4a6eb0b3ff52708fc1eb2769` |
| [Resolución General sobre disposiciones técnicas](https://cdn.comprobanteselectronicos.go.cr/xml-schemas/Resoluci%C3%B3n_General_sobre_disposiciones_t%C3%A9cnicas_comprobantes_electr%C3%B3nicos_para_efectos_tributarios.pdf) | La **política de firma** XAdES-EPES. Su URL es el identificador `SigPolicyId` y su digest es el valor `SigPolicyHash` que lleva cada firma. Descargada de la CDN de Hacienda y con hash calculado el 2026-07-25; forma en base64 `DWxin1xWOeI8OuWQXazh4VjLWAaCLAA954em7DMh0h8=`. Es la resolución MH-DGT-RES-0027-2024; los artículos que rigen la representación impresa (4, 5, 9, 11, 12, Transitorio III) se citan, a partir de una transcripción, en [mh-dgt-res-0027-2024.md](mh-dgt-res-0027-2024.md). | `0d6c629f5c5639e23c3ae5905dace1e158cb5806822c003de787a6ec3321d21f` |
| [Comprobantes Electrónicos API v1](https://www.hacienda.go.cr/docs/ComprobantesElectronicosAPI.html) | Contrato de solicitud y respuesta de la API de recepción y de seguridad OIDC. | `b1c1f37b19fca80c9093f239742423eeff128cec8b320500aa75f4b7fd09858b` |
| [Guía de uso para IdP](https://www.hacienda.go.cr/docs/Guia_IdP.pdf) | Guía operativa del IdP/OIDC. La guía misma hace referencia a la v4.2, por lo que es autoritativa para la interacción con el IdP, no para la estructura XML de la FE v4.4. | `e7a2db0f8c3f0255f74541f0c63dc8e1b199fecb2fa0325e18b0e11f55e1bedc` |
| [Aviso operativo, 21 de junio de 2025](https://www.hacienda.go.cr/docs/MANTENIMIENTO_PREVENTIVO_COMPROBANTESE_21JUNIO2025.pdf) | Cambios operativos posteriores, incluidos los endpoints y credenciales del IdP y la URL de recepción de producción. | `96833fc79558b71abc7925382c0358b3201eb8c971bab864861094fa7bd7cd97` |

La documentación remota en PDF y HTML no se incluye en el repositorio porque no se encontró permiso de redistribución. Su hash de descarga queda fijado para que una revisión posterior pueda detectar cambios. Los XSD oficiales sí se incluyen, como los artefactos mínimos legibles por máquina necesarios para una validación determinista, y están cubiertos por el verificador ejecutable.

## Inventario de los XSD oficiales v4.4

| URL del XSD | Artefacto local | SHA-256 |
|---|---|---|
| `https://www.hacienda.go.cr/docs/FacturaElectronica_V4.4.xsd` | `FacturaElectronica_V4.4.xsd` | `926ba81325bc21102755bd8e4e570a63caaca086e680a877c3a6d15d6ee8a62f` |
| `https://www.hacienda.go.cr/docs/FacturaElectronicaCompra_V4.4.xsd` | `FacturaElectronicaCompra_V4.4.xsd` | `57e4cedb12d5045884670ff2e4795d2027e69b96d45752f60cd1a1930e2768a3` |
| `https://www.hacienda.go.cr/docs/FacturaElectronicaExportacion_V4.4.xsd` | `FacturaElectronicaExportacion_V4.4.xsd` | `e571d8296bb74e86cb9ef7889601844c61ac50bedca90aa8d52badf15198242e` |
| `https://www.hacienda.go.cr/docs/MensajeHacienda_V4.4.xsd` | `MensajeHacienda_V4.4.xsd` | `b2606156042b7aa7b7f7f61945f0ff1323661b43b5a1489ad5eafad1c52fd25e` |
| `https://www.hacienda.go.cr/docs/MensajeReceptor_V4.4.xsd` | `MensajeReceptor_V4.4.xsd` | `b883e3a9321eadf2ccc1a9dc853d9e3bd483918dcd6e2152d902ddf2f244365f` |
| `https://www.hacienda.go.cr/docs/NotaCreditoElectronica_V4.4.xsd` | `NotaCreditoElectronica_V4.4.xsd` | `b7ed3347c5599e78e5683d9ae83842695ab9497e173df9cd3be8d77c0851f556` |
| `https://www.hacienda.go.cr/docs/NotaDebitoElectronica_V4.4.xsd` | `NotaDebitoElectronica_V4.4.xsd` | `3709389ccc434fb1ef4571079b1a628654fa04f07c1f3f1044b2416ba12eb7ff` |
| `https://www.hacienda.go.cr/docs/TiqueteElectronico_V4.4.xsd` | `TiqueteElectronico_V4.4.xsd` | `d7783baf818f316596d0b58b17481be689595982a248d98102d707f72967ae6e` |
| `https://www.hacienda.go.cr/docs/ReciboElectronicoPago_V4.4.xsd` | `ReciboElectronicoPago_V4.4.xsd` | `86e3aa5f0615b757a3b2e9c300973d573ac321f76adba7b4b05e59d854da82b7` |

## Antigua discrepancia entre fuentes autoritativas: RESUELTA el 2026-08-22

El anexo de abril de 2026 agrega los códigos de referencia `13`–`17` de la nota 9, mientras que el XSD de la FE enumera solo `13`–`16`. Volver a descargar el anexo el 2026-08-22 (el hash coincidió exactamente con la huella fijada) lo resolvió: **el código `17` es "Pago a comprobante electrónico" y la nota al pie 35 lo declara exclusivo del Recibo Electrónico de Pago**. La omisión del XSD de la FE es intencional, no una inconsistencia. Timbre igualmente nunca debe emitir el código `17` desde una FE, NC o ND: el bloqueo existente es correcto y ahora tiene una justificación autoritativa. Los códigos `19` y `20` están presentes en `TipoDocumentoType`, como indica la nota 10 actualizada.

La misma descarga reverificó la nota 8.1 (CodigoTarifaIVA `01`–`11` con sus notas al pie: `05`/`06`/`07` solo para NC y ND, `09` = tarifa reducida de 0,5%, `01` tarifa cero con crédito completo, `10` exenta, `11` cero sin crédito), idéntica entre las revisiones de noviembre de 2024 y abril de 2026, así que las confirmaciones de reglas de tarifa pueden citar cualquiera de las dos.

## Referencias no autoritativas

- El HTML local aportado por una persona usuaria es solo una referencia de navegación y conveniencia; su procedencia y vigencia no están establecidas.

## Procedimiento de actualización

En cada actualización de requisitos, descargá cada URL, registrá la fecha de descarga, compará los valores SHA-256, revisá las diferencias semánticas, actualizá la matriz y luego corré `docker compose run --rm api bun run fiscal:verify-artifacts`. Un hash remoto distinto es un evento de revisión, no una actualización automática.
