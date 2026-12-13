---
title: APIs públicas de Hacienda
description: Los endpoints que Hacienda expone sin credenciales y qué devuelve cada uno.
---

# APIs públicas de Hacienda

Los endpoints que Hacienda expone **sin credenciales**, y exactamente qué devuelve
cada uno. Material de referencia para el trabajo del catálogo CAByS y la derivación
de impuestos; complemento de
[`hacienda-v4.4-source-manifest.md`](hacienda-v4.4-source-manifest.md), que cubre
los *documentos* y no los *servicios*.

Todo lo marcado como **verificado** se obtuvo con `curl` el **2026-07-28** y la
forma de la respuesta se transcribió de la respuesta real. Todo lo marcado como
**sin verificar** está documentado en otra parte o se infirió, y lo dice.

Host base de los tres: `https://api.hacienda.go.cr`. Índice en
<https://api.hacienda.go.cr/docs>.

---

## 1. Padrón de contribuyentes: `/fe/ae`

**Estado: implementado.** Ver `services/core/src/hacienda/registry-client.ts` y su
test de contrato protegido `registry-live.test.ts`. No se volvió a sondear para
este documento; el contrato se mapeó cuando se construyó el cliente (resuelto el
2026-07-25).

Se usa para responder "¿este receptor es un contribuyente registrado?" bajo
`RECEIVER_VALIDATION_POLICY`.

---

## 2. Catálogo CAByS: `/fe/cabys`

**Estado: verificado el 2026-07-28.** Dos formas de consulta.

### Por código

```
GET https://api.hacienda.go.cr/fe/cabys?codigo=2312000000300
```

Devuelve un **arreglo JSON simple** (sin sobre), vacío cuando el código no existe:

```json
[
  {
    "categorias": [
      "Productos alimenticios, bebidas y tabaco; textiles, prendas de vestir y productos de cuero",
      "Productos de molinería, almidones y productos derivados del almidón; productos alimenticios, n.c.p.",
      "Productos de molinería",
      "Harinas de cereales, n.c.p.",
      "Harinas de cereales, n.c.p.",
      "Harinas de cereales, n.c.p.",
      "Harinas de cereales, n.c.p.",
      "Harina de arroz"
    ],
    "codigo": "2312000000300",
    "descripcion": "Harina de arroz",
    "impuesto": 13
  }
]
```

### Por texto libre

```
GET https://api.hacienda.go.cr/fe/cabys?q=arroz&top=2
```

Devuelve un **sobre**, y cada elemento trae además `uri` y `estado`:

```json
{
  "total": 16,
  "cantidad": 2,
  "cabys": [
    {
      "codigo": "2312000000300",
      "descripcion": "Harina de arroz",
      "categorias": [ "...8 niveles..." ],
      "impuesto": 13,
      "uri": "https://api.hacienda.go.cr/fe/cabys?codigo=2312000000300",
      "estado": ""
    }
  ]
}
```

Fijate que las dos formas devuelven **sobres distintos y conjuntos de campos
distintos**: un cliente debe manejar ambas formas y no suponer una.

### Errores y límites

**Reverificado el 2026-09-30** al diagnosticar el aborto del barrido de deriva por
un `HTTP 400`. El contrato de arriba no cambió, ni tampoco la documentación oficial
en <https://api.hacienda.go.cr/docs>: mismo host, misma ruta, `codigo` (13
dígitos) o `q` (3 o más caracteres), sin versión nueva.

| Solicitud | Respuesta |
| --- | --- |
| Un código real (30 probados, cada sección 0-9, con ceros a la izquierda) | `200`, el arreglo simple |
| Un código desconocido o mal formado (`0000000000000`, 12 o 14 dígitos, `2312-0000-00300`, `abc`) | `200 []`, **nunca** `400` |
| Ningún parámetro utilizable (`/fe/cabys`, `?codigo=`, `?q=`) | `400` |
| Por encima del límite documentado | `429` (según la documentación; no se alcanzó con 200 consultas seguidas) |

El `400` es **del borde de Akamai**, no de la aplicación de Hacienda: no trae los
encabezados `x-origin-app` / `x-origin-route` (que toda respuesta del origen
incluye), y su cuerpo es un archivo estático con un `ETag` de septiembre de 2025:

```json
{ "code": 400, "status": "Bad Request, please review your request and try again" }
```

Consecuencias para un cliente:

- Un `400` para un código bien formado no dice nada sobre ese código. No es
  "ausente" ni un error por código que se pueda omitir; `cabys-client.ts` lanza una
  excepción y el barrido de deriva se aborta.
- La presencia de `x-origin-app` indica quién respondió, razón por la cual
  `CabysHttpResponseError` lo registra como `servedBy: "origin" | "edge"`.
- Límites documentados: 100 solicitudes en 5 s o 1 200 en 2 minutos; excederlos
  responde `429` y bloquea la IP por 10 minutos. El User-Agent no se filtra (ninguno,
  el de curl y el de un navegador responden igual).

### Lo que **no** te da

Esta lista es la razón por la que el servicio de catálogo CAByS existe:

| Falta | Consecuencia |
| --- | --- |
| **Sin endpoint masivo** | ~20 500 códigos alcanzables solo con una consulta o una página de búsqueda a la vez. La ingesta local es inevitable para la búsqueda y para la emisión sin conexión. |
| **Sin señal de versión ni de frescura** | Sin `ETag`, sin `Last-Modified`, sin campo de versión del catálogo. No podés preguntar "¿cambió algo desde la última vez?"; solo podés comparar. |
| **Sin fecha de vigencia** | `impuesto` es la tarifa de *ahora*. Re-derivar una factura de un período anterior no puede hacerse contra esta API. |
| **Sin `CodigoTarifaIVA`** | `impuesto: 13` es un **número**. El XML necesita el *código* (`08`). La correspondencia no viene en la respuesta. |
| **Semántica de `estado` sin documentar** | Llegó como `""` en cada fila observada. Si marca códigos retirados o sustituidos es **desconocido** y debe establecerse antes de confiar en él. |

---

## 3. Autorizaciones de exoneración: `/fe/ex`

**Estado: verificado parcialmente el 2026-07-28.** Se observó la ruta de fallo; la
ruta de éxito no.

```
GET https://api.hacienda.go.cr/fe/ex?autorizacion=AL-XXXXXXXX-XX
```

**El formato del número de autorización NO está verificado.** `AL-00000000-00` es la
sonda sintética usada en el `curl` de abajo, no un número real observado: se eligió
para que fuera ciertamente desconocido y poder ejercitar la ruta del 404. Hacienda
no ha publicado ningún formato. La única restricción autoritativa es la del XSD,
sobre `Exoneracion/NumeroDocumento`: `xs:string`, `minLength=3`, `maxLength=40`
(ver `fe-v4.4-conformance-matrix.md`), y los propios fixtures FE 4.4 de este
repositorio llevan `AB-123` y `EX-2026-000123`, ninguno de los cuales se parece a la
sonda.

Leer la sonda como una especificación de formato produjo una vez un bug real:
`exoneration-client.ts` rechazó brevemente todo número que no coincidiera con
`AA-99999999-99` *antes de enviarlo*, lo cual habría rechazado localmente a
compradores legítimamente exonerados sin que Hacienda llegara a ser consultada. Ahora
el cliente acota solo lo que acota el XSD y deja que el 404 sea la autoridad. No
vuelvas a derivar un formato a partir de este ejemplo.

Una autorización desconocida devuelve **HTTP 404** con un cuerpo JSON (verificado):

```json
{
  "code": 404,
  "status": "Information no available on this system, please try again with new values"
}
```

**Sin verificar:** la forma de la respuesta 200. Fuentes secundarias la describen
como la que devuelve al titular de la autorización, su ventana de vigencia, el
porcentaje exonerado y el conjunto de códigos CAByS que cubre, que es lo que
necesita la verificación de cobertura de la derivación de impuestos. Esto debe
confirmarse contra un número de autorización real antes de confiar en el cliente de
exoneraciones.

> Un número de autorización real es parte de los asuntos tributarios de un cliente.
> Conseguí uno para pruebas por el canal normal y mantenelo fuera del repositorio y
> de los fixtures de test; el test en vivo protegido debe leerlo del entorno, como
> lo hace `registry-live.test.ts`.

---

## Reverificar

Ninguno necesita credenciales, así que cualquiera de los anteriores puede
verificarse de nuevo directamente:

```bash
curl -s "https://api.hacienda.go.cr/fe/cabys?codigo=2312000000300"
curl -s "https://api.hacienda.go.cr/fe/cabys?q=arroz&top=2"
curl -s -w '\nhttp=%{http_code}\n' "https://api.hacienda.go.cr/fe/ex?autorizacion=AL-00000000-00"
```

Si una forma de aquí deja de coincidir, tratá este documento como incorrecto y
corregilo: es observación transcrita, no un contrato que Hacienda haya prometido
mantener.
