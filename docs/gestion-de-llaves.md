---
title: Gestión de llaves
description: Cifrado de sobre de los secretos en reposo: llave maestra, OpenBao y cómo adoptar un gestor externo.
---

# Gestión de llaves

Los secretos en reposo (el PKCS#12, su PIN, la contraseña del IdP de Hacienda)
pasan por `KeyProvider` (`lib/key-provider.ts`). Hay tres implementaciones,
elegidas solo por configuración; `createKeyProvider` es la única fábrica desde la
que construyen todos los puntos de entrada, porque una API que sella sobres que
el worker no puede abrir sería el peor bug disponible aquí.

| configuración | proveedor | custodia |
| --- | --- | --- |
| nada definido (por defecto) | `localMasterKeyProvider` | `TIMBRE_MASTER_KEY`, en el entorno de este proceso |
| `TIMBRE_KEY_CURRENT_ID` + `TIMBRE_KEY_CURRENT` | `rotatingKeyProvider` | igual, pero la llave tiene nombre y es rotable |
| `TIMBRE_TRANSIT_URL` + `TIMBRE_TRANSIT_TOKEN` | `transitKeyProvider` | un gestor de llaves externo del que este proceso nunca tiene una llave |

## ¿Alcanza con la opción por defecto?

Depende de quién seas, y la respuesta honesta no es la misma para todos.

`localMasterKeyProvider` **no es criptografía débil**: es AES-256-GCM, la misma
primitiva que usa la ruta del gestor de llaves. Lo que le falta es CUSTODIA. La
llave vive en el entorno del proceso, de modo que:

- un volcado de la base de datos más un `.env` filtrado es cada certificado de
  firma almacenado;
- no hay forma de revocar el acceso de la aplicación después del hecho;
- nada registra que un certificado se haya abierto alguna vez.

**Autoalojar un solo contribuyente, en una máquina que controlás:** la opción por
defecto es defendible. Definí una `TIMBRE_MASTER_KEY` real (el valor por defecto
de Compose son 32 bytes en cero, un valor publicado) y protegela como al propio
certificado. Con `NODE_ENV=production` (la imagen de producción lo fija) el proceso
se niega a arrancar con la llave en cero.

**Custodiar certificados de otras personas:** no lo es. Una sola fuga del entorno
es la identidad de firma de todos los clientes, y no podés demostrarle a ninguno
que no ocurrió.

## El gestor de llaves externo: OpenBao

```sh
docker compose -f compose.yaml -f compose.kms.yaml up -d
docker compose -f compose.yaml -f compose.kms.yaml exec api bun run kms:init
```

**OpenBao**, no HashiCorp Vault: Vault pasó a la BUSL en 2023 y ya no es software
libre. OpenBao es el fork de la Linux Foundation bajo MPL-2.0, compatible a nivel
de API y autoalojable en un solo contenedor. Un KMS en la nube (AWS, GCP, Azure)
implementa las mismas dos operaciones y se conecta detrás de `TransitClient` sin
que cambie ningún llamador.

**No se escribió ningún servidor de llaves aquí, y es deliberado.** La criptografía
ya estaba resuelta; lo que aporta un gestor de llaves es control de acceso,
auditoría, sellado y desellado, alta disponibilidad y respaldo del material de
llaves. Construir eso mal es peor que no tenerlo, porque otorga una confianza que
no se ha ganado.

**Cifrado de sobre, no cifrado remoto.** Transit cifraría con gusto cualquier
payload, y usarlo así sería incorrecto por partida doble: un PKCS#12 pesa varios
kilobytes y cada firma se volvería una ida y vuelta que lo lleva, y el gestor de
llaves terminaría guardando la llave privada del contribuyente, lo opuesto al
objetivo. Por eso cada secreto se cifra localmente bajo una **llave de datos de
un solo uso** y solo esa llave de 32 bytes se envía a envolver. El gestor de
llaves nunca ve un certificado.

`compose.kms.yaml` corre OpenBao en modo `-dev`: en memoria, autodesellado, con
un token raíz fijo. Cada una de esas características es incorrecta para
producción, que necesita almacenamiento persistente, una estrategia real de
desellado y un AppRole acotado en lugar de root. **Reiniciar ese contenedor
destruye la llave de Transit y todo secreto sellado bajo ella**: aceptable para
una base de datos de desarrollo, catastrófico en cualquier otro lado.

## Adoptar un gestor de llaves es una migración, no un precipicio

Todo certificado ya almacenado se selló bajo `TIMBRE_MASTER_KEY`, que el gestor de
llaves nunca tuvo. Por eso el proveedor Transit mantiene a la llave local capaz de
**leer** mientras todo lo nuevo se sella en el gestor de llaves:

```sh
# 1. Configurá el gestor de llaves en api Y worker, y reinícialos.
#    TIMBRE_MASTER_KEY se queda exactamente como está.
# 2. Mové lo que ya está almacenado.
docker compose exec api bun run keys:rotate -- --dry-run
docker compose exec api bun run keys:rotate
```

El paso 1 antes del paso 2 no es una preferencia de estilo: la rutina escribe
sobres que la configuración anterior no puede leer.

La misma rutina maneja la rotación de la propia llave del gestor de llaves:
rotala en OpenBao (`POST /v1/transit/keys/{key}/rotate`) y luego corré
`keys:rotate` para mover las filas almacenadas a la versión nueva. `keys:rotate`
le pregunta al gestor de llaves cuál es la versión actual en lugar de suponerla,
porque el id de llave del sobre registra la versión y adivinar saltaría filas
como hechas mientras siguen en una versión a punto de retirarse.

## Verificado contra un OpenBao real

`bun run test:kms` (protegido por `RUN_TRANSIT_INTEGRATION_TESTS`) ejercita el
formato de red contra un servidor en vivo: un falso escrito junto al cliente
estaría de acuerdo con él por construcción, así que una mala lectura de la forma
de respuesta de `datakey` o del prefijo del texto cifrado pasaría todos los tests
unitarios y fallaría con el primer certificado real.

De punta a punta, se corrió toda la cadena: un certificado real sellado bajo
OpenBao, abierto por el worker, usado para firmar una Factura Electrónica y
aceptado por el sandbox de Hacienda.
