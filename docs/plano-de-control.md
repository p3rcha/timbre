---
title: Plano de control
description: Cómo se crean cuentas, proyectos y API keys en un despliegue y qué credencial protege esa superficie.
---

# Plano de control

El aprovisionamiento (crear cuentas, proyectos y API keys) vive detrás de su
propia credencial en `/core/v1/control`, y **no se monta en absoluto salvo que
`TIMBRE_CONTROL_PLANE_TOKEN` esté definido**. Un despliegue autoalojado con un
solo contribuyente no tiene nada que aprovisionar, así que la superficie no
debería existir para ser sondeada.

```sh
export TIMBRE_CONTROL_PLANE_TOKEN=$(openssl rand -base64 48)

curl -X POST localhost:3000/core/v1/control/accounts   -H "authorization: Bearer $TIMBRE_CONTROL_PLANE_TOKEN"   -H 'content-type: application/json'   -d '{"name":"Contadores CR"}'

curl -X POST localhost:3000/core/v1/control/accounts/$ACCOUNT/projects   -H "authorization: Bearer $TIMBRE_CONTROL_PLANE_TOKEN"   -H 'content-type: application/json'   -d '{"name":"production","environment":"production",
       "webhookUrl":"https://example.com/hook","rateLimit":1000}'

curl -X POST localhost:3000/core/v1/control/projects/$PROJECT/api-keys   -H "authorization: Bearer $TIMBRE_CONTROL_PLANE_TOKEN"
```

Que los documentos aceptados de una cuenta reciban un PDF es una capacidad que el
plano de control activa o desactiva, igual que las dos asignaciones:
`POST /core/v1/control/accounts/$ACCOUNT/features` con
`{"representationEnabled": false}` para un plan que no incluye PDF. Por defecto es
`true`, así que un despliegue autoalojado y toda cuenta anterior al flag siguen
generándolo. Aplica a los documentos aceptados a partir de ese momento.

Ver `docs/architecture/tenancy.md` para cómo esto separa un despliegue autoalojado
de uno multiinquilino.

## Dos credenciales que nunca deben cruzarse

| | token de control | API key de proyecto |
| --- | --- | --- |
| Crear cuentas, proyectos, keys | sí | **no** |
| Emitir y leer documentos | **no** | sí, dentro de su propia cuenta |
| En manos de | el plano de control del despliegue | el cliente |

Una key de proyecto que pudiera crear cuentas sería una escalada de privilegios
de un cliente hacia todos, así que son superficies separadas y no un permiso más
dentro de la misma key. El gateway registra las rutas de control **antes** del
middleware de key de proyecto que coincide con `/core/v1/*`, y
`routes/control.test.ts` fija ambas direcciones (una key de proyecto es rechazada
en el plano de control, y el token de control es rechazado en las rutas del
cliente), porque ese orden es el tipo de cosa que una edición posterior podría
deshacer en silencio.

## De qué se cuida

**El secreto de la API key se muestra una sola vez.** Solo se guarda su SHA-256 y
ninguna ruta de lectura lo devuelve de nuevo: una key recuperable desde la base
de datos es una key que una persona operadora, un respaldo o un volcado pueden
usar para presentar documentos como contribuyente ajeno. Lleva el prefijo
`timbre_sk_` para que una fuga sea fácil de encontrar con grep y de detectar con
herramientas de escaneo de secretos.

**El token se compara en tiempo constante**, y cada rechazo es idéntico byte por
byte sin importar qué falló: un mensaje que distinguiera "sin encabezado" de
"token incorrecto" le diría a quien sondea que el plano de control está habilitado
aquí.

**Un tiempo de revocación nunca se mueve.** Revocar dos veces conserva el primero:
el momento en que una credencial dejó de ser válida es un hecho de auditoría.

**Nada se crea a medio conectar.** Un proyecto bajo una cuenta inexistente
autenticaría keys hacia la nada, y cada consulta de alcance del código se une a
través de la cuenta, así que la referencia se verifica y no se da por buena. Las
URL de webhook deben ser `https`: las notificaciones de facturas llevan una clave
y una identificación de contribuyente.

## Qué deliberadamente no hace

Usuarios, sesiones, permisos, planes, facturación. Eso le corresponde a quien
llame, y dejarlo fuera es lo que permite que el mismo motor sirva a un
contribuyente autoalojado y a una oferta alojada multiinquilino sin saber en
cuál está.
