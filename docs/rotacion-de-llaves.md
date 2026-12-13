---
title: Rotación de llaves
description: Rotar la llave de cifrado sin tiempo de inactividad y volver a cifrar lo almacenado.
---

# Rotación de llaves

Los secretos en reposo (el PKCS#12, su PIN, la contraseña del IdP de Hacienda) se
sellan a través de `KeyProvider`. Rotar la llave que los sella requiere tres
cosas, y el orden importa:

```sh
# 1. Generá una llave nueva de 32 bytes.
openssl rand -base64 32

# 2. Configurala en api Y worker, y reinícialos. TIMBRE_MASTER_KEY
#    se queda exactamente como estaba: es la que abre todo lo sellado hasta ahora.
#      TIMBRE_KEY_CURRENT_ID=2026-08-primary
#      TIMBRE_KEY_CURRENT=<la llave en base64>

# 3. Solo entonces, volvé a cifrar lo almacenado.
docker compose exec api bun run keys:rotate -- --dry-run
docker compose exec api bun run keys:rotate
```

El paso 2 antes del paso 3 no es una preferencia de estilo: la rutina escribe
sobres en un formato que la configuración anterior no puede leer, así que
correrla contra servicios que no se reconfiguraron es una caída. El script se
niega a arrancar cuando no hay una llave actual configurada, pero no puede saber
si los servicios *en ejecución* se reiniciaron: esa parte es tuya.

Cuando una rotación posterior retire una llave, mantenela disponible para lectura
listándola en `TIMBRE_KEY_PREVIOUS` (`[{"id":"...","key":"base64"}]`) hasta que
`keys:rotate` reporte que no queda nada por mover. Solo entonces es seguro
descartarla.

## Qué lo hizo posible

El sobre almacenado era `[version][iv][ciphertext]` y **no llevaba identificador
de llave**, así que dada una fila no había forma de saber qué llave la selló. Eso
es lo que realmente bloqueaba la rotación, no la ausencia de un ciclo de
recifrado: dos llaves no podían estar vivas a la vez y no se podía verificar que
una pasada de recifrado hubiera terminado. Los sobres ahora son
`[2][idLength][id][iv][ciphertext]`.

Los sobres versión 1 se leen **para siempre**. Todo certificado que ya está en una
base de datos es uno, y una rotación que exigiera volver a dar de alta a cada
emisor no es una rotación que nadie correría. `TIMBRE_MASTER_KEY` es lo que los
abre, razón por la cual nunca se elimina.

Un despliegue que no define ninguna de las variables de rotación obtiene
`localMasterKeyProvider` y sobres versión 1, byte por byte lo que tenía antes. La
rotación es opcional y aditiva. Una configuración a medias (un id sin llave, o
llaves previas sin una actual) se **rechaza al arrancar** en lugar de recurrir a
un valor por defecto, porque una persona operadora que cree haber rotado y no lo
hizo es el peor resultado disponible.

## La regla que la rutina no rompe

**Verificar antes de escribir.** Un certificado de firma no es regenerable: la
llave del emisor existe en un solo lugar, y una fila sobrescrita con un sobre que
no se puede abrir es un certificado destruido, no uno que baste volver a
procesar. Cada fila se sella, los bytes sellados se vuelven a abrir, el resultado
se compara con el texto plano y solo entonces ocurre el UPDATE, una fila por
transacción. Una fila que falla queda exactamente como estaba y se nombra en el
reporte; una fila cuyo sobre no se puede analizar en absoluto se reporta y **nunca
se reescribe**, porque reemplazar un valor ilegible por otro valor ilegible
destruye la evidencia de lo que salió mal.

Las filas que ya están selladas bajo la llave actual se omiten, así que la
rutina es segura de correr dos veces y se puede reanudar tras una interrupción.
"Correla hasta que reporte que no queda nada por rotar" es una buena forma de
terminar.
