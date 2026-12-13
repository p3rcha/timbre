---
title: Inquilinato: un motor, dos despliegues
description: Cómo el mismo motor sirve a un contribuyente en su servidor y a muchos en una oferta alojada.
---

# Inquilinato: un motor, dos despliegues

El mismo binario factura para un contribuyente en su propio servidor y para cientos
en una oferta alojada. La diferencia no está en el motor: está en **quién crea las
cuentas**.

Verificado contra el código el 2026-08-24. `accounts`, `projects`, `api_keys` e
`issuer_profiles` ya existen; lo que faltaba era la superficie que los crea.

---

## Despliegue 1: autoalojado

Un contribuyente, su certificado, su servidor. No hay plano de control porque no
hay nada que aprovisionar: `db/seed.ts` crea la cuenta, el proyecto y la key una
sola vez.

**Esto funciona hoy.** Es el caso de una sola cuenta.

```
┌─────────────────────────────────────────────────────────────┐
│ MOTOR: todo lo de abajo es Timbre. No corre nada más.       │
│                                                             │
│  account (cuenta): el límite del inquilino                  │
│  ┌───────────────────────────────────────────────────────┐  │
│  │ "Ferretería López"                                    │  │
│  │ id + nombre. Sin usuarios, sin login, sin plan.       │  │
│  └───────────────────────────────────────────────────────┘  │
│                          │ contiene                         │
│  project (proyecto): ambiente y límites                     │
│  ┌───────────────────────────────────────────────────────┐  │
│  │ production · límite de tasa · webhook · una API key   │  │
│  └───────────────────────────────────────────────────────┘  │
│                          │ emite como                       │
│  issuer (emisor): el contribuyente que firma                │
│  ┌───────────────────────────────────────────────────────┐  │
│  │ 3-101-111111                                          │  │
│  │ certificado · régimen · sucursales · terminales       │  │
│  │ secuencias fiscales                                   │  │
│  └───────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

---

## Despliegue 2: nube

El mismo motor, sin un solo cambio en su configuración fiscal. Por encima vive
**tu backend** (usuarios, organizaciones, login, planes, facturación), que habla con
el motor por HTTP con un token de control.

El motor nunca aprende qué es un plan. Solo sabe que esta cuenta admite *N*
emisores.

```
┌─────────────────────────────────────────────────────────────┐
│ TU BACKEND: el plano de control que vas a construir         │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐       │
│  │ usuarios·org │  │ facturación  │  │ alta de      │       │
│  │ login, perm. │  │ planes, tiers│  │ clientes     │       │
│  └──────────────┘  └──────────────┘  └──────────────┘       │
└─────────────────────────────────────────────────────────────┘
             │
             │  POST /core/v1/control/accounts
             │  Bearer TIMBRE_CONTROL_PLANE_TOKEN
             ▼
┌─────────────────────────────────────────────────────────────┐
│ MOTOR                                                       │
│                                                             │
│  accounts: una por cliente, creadas por el plano de control │
│  ┌───────────────┐ ┌───────────────┐ ┌───────────────────┐  │
│  │ Ferretería    │ │ Café Central  │ │ Contadores CR     │  │
│  │ maxIssuers 1  │ │ maxIssuers 1  │ │ maxIssuers 50     │  │
│  └───────────────┘ └───────────────┘ └───────────────────┘  │
│         │ cada una con sus proyectos y su API key           │
│  issuers: el tier decide cuántos                            │
│  ┌───────────────┐ ┌───────────────┐ ┌───────────────────┐  │
│  │ 3-101-111111  │ │ 3-101-222222  │ │ 3-101-333333 …+47 │  │
│  │ 1 de 1        │ │ 1 de 1        │ │ 48 de 50          │  │
│  └───────────────┘ └───────────────┘ └───────────────────┘  │
└─────────────────────────────────────────────────────────────┘
             ▲
             │  POST /core/v1/invoices
             │  Bearer <la API key del proyecto>
             │
     el ERP o POS del cliente factura directo contra el motor
```

**Por qué el límite vive en el motor.** `accounts.max_issuers` es un entero. El
motor lo hace cumplir; tu backend lo define según el plan. El sistema de tiers vive
por completo afuera y el motor no aprende nada del negocio, que es la regla que
esta separación existe para mantener.

---

## Qué vive dónde

La columna de la derecha es la que importa: lo que el motor **nunca** sabrá, para
que el backend que está encima pueda reemplazarse sin tocarlo.

| Responsabilidad | Dueño | Estado |
| --- | --- | --- |
| Emisión, firma XAdES, envío a Hacienda | motor | hecho |
| Secuencias fiscales sin huecos | motor | hecho |
| Custodia de certificados (OpenBao o local) | motor | hecho |
| Catálogo CAByS e impuesto derivado | motor | hecho |
| La cuenta como límite del inquilino | motor | hecho |
| Aislamiento entre cuentas al emitir | motor | hecho |
| Crear cuentas, proyectos y keys | motor | hecho |
| Varios emisores por cuenta, más el límite | motor | hecho |
| Usuarios, login, sesiones | **nunca** | tu backend |
| Planes, tiers, facturación SaaS | **nunca** | tu backend |
| Alta comercial, soporte | **nunca** | tu backend |

**El límite es técnico, no una licencia.** Quien autoaloje puede poner
`max_issuers` en lo que quiera. Es normal y esperable en software libre: el límite
protege el aprovisionamiento de tu nube, no el modelo de negocio.

---

## Dos keys, dos poderes

Hoy el motor tiene una sola superficie de autenticación: una API key que resuelve
un proyecto. **Ninguna ruta toca `accounts`**: solo el seed las crea. Por eso un
backend en la nube todavía no puede registrar un cliente.

```
token de control: solo tu backend lo tiene
  ├─ crear una cuenta           (con su maxIssuers)
  ├─ crear un proyecto          (ambiente, límite de tasa, webhook)
  └─ emitir / revocar API keys  (el secreto se devuelve exactamente una vez)

key de proyecto: la tiene el cliente
  ├─ emitir documentos          (solo dentro de su propia cuenta)
  ├─ leer sus propios documentos (artefactos, procedencia, operaciones)
  └─ no puede crear cuentas     (ni ver ninguna otra)
```

Una key de proyecto que pudiera crear cuentas sería una escalada de privilegios de
un cliente hacia todos. Por eso son superficies separadas y no un permiso más dentro
de la misma key.

---

## Cómo funciona, ya construido

**Aprovisionamiento.** `POST /core/v1/control/accounts` acepta un `maxIssuers`
opcional (por defecto 1) y `POST /core/v1/control/accounts/{id}/allowance` lo mueve
cuando cambia el plan. Una baja no elimina nada: borrar el perfil de emisor de un
contribuyente para ajustarse a un cambio de facturación destruiría un certificado de
firma por una factura. La cuenta simplemente no puede agregar más hasta volver a
estar por debajo del número.

**Nombrar un emisor.** Todo endpoint con alcance de cuenta acepta un `?issuerId=`
opcional. Omitirlo es el caso normal y es lo que mantiene las llamadas de un
despliegue autoalojado exactamente como estaban. Una cuenta que tiene varios
**debe** nombrar uno: el servicio rechaza con `issuer_id_required` en lugar de
elegir, porque estos endpoints suben certificados de firma y registran terminales de
numeración, y adivinar a qué contribuyente se refería una solicitud sin calificar es
como un certificado termina en el perfil equivocado.

**El límite.** Dar de alta al emisor número N+1 se rechaza con
`issuer_limit_reached` (HTTP 409), verificado antes de analizar cualquier
certificado. La misma regla se aplica de nuevo dentro del insert, bajo un
`SELECT ... FOR UPDATE` sobre la fila de la cuenta (la técnica que usa
`fiscal/numbering.ts` para un consecutivo), porque la primera verificación es
leer-y-luego-escribir y dos altas concurrentes pueden ver ambas que hay espacio.

```
account maxIssuers = 2
alta #1 -> 201
alta #2 -> 201
alta #3 -> 409 issuer_limit_reached

GET /issuers, 2 emisores, sin id  -> 400 issuer_id_required
GET /issuers?issuerId=...         -> 200
```

**Capacidades opcionales.** `POST /core/v1/control/accounts/{id}/features` activa
lo que reciben los documentos de una cuenta más allá del mínimo fiscal; hoy solo
`representationEnabled`, que indica si a un documento aceptado se le debe un PDF.
Mismo principio que las asignaciones: el motor guarda el resultado, un booleano, y
nunca sabe qué plan lo produjo. Por defecto es `true`, así que un despliegue
autoalojado no necesita nada. Un cambio aplica a los documentos aceptados después;
un documento aceptado registra la decisión en su fila de render (`not_enabled`), y la
lectura de su factura lo dice con `representation_not_enabled`.

### Lo que ya está resuelto

El aislamiento entre cuentas al emitir ya existe. `findIssuerTaxProfile` une al
emisor con el proyecto que llama **a través de la cuenta**:

```sql
FROM issuer_profiles
INNER JOIN projects ON issuer_profiles.account_id = projects.account_id
WHERE issuer_profiles.id = :issuerId AND projects.id = :projectId
```

Un proyecto solo puede nombrar un emisor de su propia cuenta, sea que esa cuenta
tenga uno o cincuenta. Eliminar el índice único no abre ningún hueco.
