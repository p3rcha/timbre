---
title: Pruebas de carga y de fallos
description: Cómo correr la carga contra un stack aislado, qué prueba cada corrida y el stub de Hacienda.
---

# Pruebas de carga y de fallos

Los drivers de carga y de fallos corren contra `compose.load.yaml`, una **superposición** que
sustituye exactamente tres direcciones (el IdP de Hacienda, su API de recepción y
su padrón de contribuyentes) por un stub HTTP del propio repositorio. Todo lo
demás (api, worker, Postgres, Redis) es el mismo código que corre la topología
por defecto, porque una corrida de carga que cambia lo que se está probando mide
otra cosa.

```sh
docker compose -f compose.yaml -f compose.load.yaml up -d
docker compose -f compose.yaml -f compose.load.yaml run --rm loadgen   # carga
docker compose -f compose.yaml -f compose.load.yaml run --rm chaos     # fallos
./scripts/overnight.sh                                                 # toda la matriz
```

En Windows, corré la matriz con el port de PowerShell:

```powershell
.\scripts\overnight.ps1
.\scripts\overnight.ps1 -SoakTotal 5000   # una noche más corta
```

**No corras `bash scripts/overnight.sh` en Windows.** En un Windows 11 típico,
`bash` resuelve a `C:\Windows\System32\bash.exe`, que es WSL: una vista distinta
del sistema de archivos (`G:\code\timbre` es `/mnt/g/code/timbre`) y
potencialmente un contexto de Docker distinto. Parece que debería funcionar y
luego no lo hace, lo cual es peor que no tenerlo. Git Bash sí funciona si lo
preferís: `& "C:\Program Files\Git\bin\bash.exe" scripts/overnight.sh`.

Los dos scripts se mantienen sincronizados a mano. Si cambiás uno, cambiá el otro.
El port de PowerShell escapa el JSON de la política de fallos como
`{\"key\":value}`, lo cual no es decoración: Windows PowerShell le entrega a un
`.exe` nativo una línea de comandos aplanada y le quita las comillas dobles sin
escapar en el camino, así que el stub recibiría un JSON mal formado y rechazaría
la política.

Los reportes se guardan en `./load-runs/` en el host (ignorado por git) como
pares de archivos `.json` y `.md`. Ambos drivers terminan con código distinto de
cero cuando fallan, así que una corrida desatendida se juzga por su código de
salida.

**No corras `RUN_DATABASE_INTEGRATION_TESTS=true bun test` mientras una corrida
está en curso.** Vacía `electronic_invoices` por completo, lo que borra las filas
que la corrida está por juzgar; entonces cada invariante se cumple de forma vacua
sobre una tabla vacía. El driver hace fallar una corrida cuyas creaciones
aceptadas no dejaron filas, así que esto se detecta y no se cree, pero la corrida
igual se desperdicia.

Las fases de fallos son lentas por naturaleza, no por ineficiencia: cada documento
sondea a Hacienda cada `INVOICE_POLL_INTERVAL_MS` (15 s) hasta que se resuelve, y
`processingQueries` decide cuántos de esos sondeos no son terminales. Una fase de
fallos de mil documentos son decenas de minutos de mayormente esperar.

Es una superposición y no un perfil de compose a propósito: un perfil vive en
`compose.yaml`, a un `--profile` mal escrito de un stack que cree estar hablando
con Hacienda mientras habla con un stub.

## Qué prueba realmente una corrida

El rendimiento y la latencia son la salida SECUNDARIA. La salida primaria es
`src/loadtest/invariants.ts`, y una corrida que es rápida mientras viola una de
estas ha fallado:

| Invariante | Por qué es la que importa |
| --- | --- |
| `no_duplicate_consecutive` | Dos documentos bajo un mismo `NumeroConsecutivo` son una colisión que la autoridad tributaria resuelve contra el contribuyente. Lo único que lo impide es el `SELECT ... FOR UPDATE` en `allocateNumbering`, razón por la cual la contención tiene que demostrarlo. |
| `no_gap_in_consumed_range` | Un consecutivo consumido y luego abandonado es un hueco permanente en una secuencia fiscal. |
| `sequence_matches_consumed` | El contador avanzó pero ningún documento lleva el número. |
| `draft_holds_no_consecutive` | Se tomó un número antes de que se hubieran activado todos los rechazos. |
| `no_duplicate_clave` | Colisión de identidad de documento. |
| `numero_consecutivo_matches_consecutive` | Un error de formato que solo aparece bajo concurrencia pasa todas las verificaciones anteriores: único, contiguo y equivocado. |
| `no_blind_resubmission` | Volver a enviar con POST un documento cuyo destino se desconoce es una presentación fiscal duplicada. |
| `all_invoices_terminal` | Un documento atascado es un documento sin presentar. |

`LOAD_REFUSAL_RATIO` mezcla en la carga creaciones deliberadamente inválidas. No
son ruido: la regla de que cada rechazo ocurre *antes* de consumir un consecutivo
solo puede detectarse rota mientras la secuencia está disputada.

**Terminal no es lo mismo que exitoso.** `permanent_error` es terminal, así que
todas las invariantes anteriores pueden cumplirse en una corrida en la que nunca
se presentó nada, que es lo que la primera versión de este arnés reportó como
APROBADO sobre 21 documentos que habían fallado al firmar.
`LOAD_MAX_PERMANENT_ERRORS` (por defecto 0) es lo que lo impide, y el reporte lo
dice claramente cuando se activa.

## El stub de Hacienda

`src/testing/hacienda-stub.ts`, servido por `scripts/hacienda-stub.ts`. Existe
junto a `src/hacienda/fake-server.ts` porque ese es un falso a nivel de `fetch`
dentro de un solo proceso: el contenedor `worker` no puede alcanzar una función en
el heap del ejecutor de tests.

Los fallos se sortean con un PRNG **con semilla** (`STUB_SEED`, impresa en cada
reporte), así que los fallos de una corrida nocturna son reproducibles. Los
controles son `STUB_LATENCY_MS`, `STUB_SUBMIT_THROTTLE_RATE`,
`STUB_SUBMIT_LOST_RATE`, `STUB_SUBMIT_ERROR_RATE`, `STUB_QUERY_ERROR_RATE`,
`STUB_REGISTRY_UNKNOWN_RATE`, `STUB_REGISTRY_ERROR_RATE`,
`STUB_PROCESSING_QUERIES` y `STUB_REJECT_RATE`, todos modificables también en
tiempo de ejecución mediante `POST /__control` (que **rechaza un campo
desconocido** en lugar de ignorarlo, para que un control mal escrito no pueda
reportar un fallo que nunca inyectó).

La distinción sobre la que gira toda la suite de fallos es la que hay entre los
dos envíos ambiguos, indistinguibles para el cliente en el momento del fallo:

- `submitErrorRate`: 500, documento **conservado**. La consulta lo encuentra; un
  nuevo POST sería una presentación duplicada.
- `submitLostRate`: 500, **nada conservado**. La consulta da 404; exactamente un
  nuevo POST confirmado como seguro es lo correcto.

Un 429 es un tercer caso y no es ambiguo en absoluto: Hacienda respondió y se
negó a tomar el documento, así que reintentar es lo correcto. El stub los cuenta
por separado (`refused`) precisamente para que la invariante no confunda un
reintento correcto con una presentación duplicada.

**Reiniciá el stub entre corridas** (`overnight.sh` lo hace). Guarda estado por
clave en memoria, y un stub desactualizado es el único modo de fallo que hace que
una fase reporte éxito sobre un fallo que nunca se disparó.

## El certificado de firma

El seed de desarrollo guarda un PKCS#12 de relleno que no se puede analizar, lo
cual es correcto para un seed y fatal para una corrida de carga: cada documento
llega al worker, falla al firmar y termina en `permanent_error` sin haber probado
nada. Ambos drivers instalan primero un certificado generado por la ruta real
`PUT /core/v1/issuers/certificate` (a través de ella, no alrededor), de modo que
la validación del alta se ejercita y no se omite.

`src/testing/load-certificate.ts` genera uno en proceso, por corrida. Es
autofirmado, está rotulado NON-PRODUCTION en su propio sujeto y lleva el
SERIALNUMBER (`CPJ-3-101-123456`) que exige el alta de emisores, razón por la cual
el antiguo `test-only.p12`, cuyo sujeto es un CN simple, no puede usarse aquí.

Se genera en lugar de versionarse porque `.gitignore` rechaza `*.p12` de plano, y
esa protección vale más que un fixture en caché: ningún PKCS#12 puede llegar al
repositorio por accidente, sin juzgar caso por caso cuáles son "seguros". Un
clon nuevo no necesita ningún paso extra.
