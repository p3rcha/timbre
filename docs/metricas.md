---
title: Métricas
description: Las métricas de Prometheus y el resumen operativo que el motor expone por proyecto.
---

# Métricas

`GET /core/v1/ops/metrics` sirve la exposición de Prometheus para el proyecto que
llama, junto al JSON de `GET /core/v1/ops/summary`.

```
timbre_invoices{project="...",status="accepted"} 4000
timbre_invoices_non_terminal{project="..."} 0
timbre_invoices_stuck{project="..."} 0
timbre_invoices_stuck_oldest_age_seconds{project="..."} 1800
timbre_webhook_deliveries_pending{project="..."} 5
```

Está limitado a un proyecto, porque la key de proyecto es la única autenticación
que tiene la API: un scraper corre un objetivo por proyecto. La vista de operador
entre cuentas requiere una autenticación de operador real y está ausente a
propósito, en lugar de aproximarse.

Se rige por tres reglas, cada una evita una forma en que un endpoint de métricas
miente:

- **Las edades son segundos.** El sufijo `_seconds` es lo que asumen todos los
  paneles y umbrales de alerta; emitir milisegundos bajo ese nombre es un error
  silencioso de factor 1000 en cada alerta construida sobre él.
- **Una edad ausente no emite muestra**, en lugar de cero. Cero significa "el
  elemento más antiguo es nuevo", que es lo opuesto a "no hay elementos": una
  cola vacía se vería como una línea plana y sana para siempre. Los conteos son
  distintos: cero facturas atascadas es un cero real y útil, y se emite.
- **Los ids de factura se cuentan, nunca se exportan.** `/summary` nombra los
  documentos atascados porque es una lectura autenticada para un proyecto; las
  métricas se raspan, se retienen y con frecuencia se envían a un panel de
  terceros. Además, una etiqueta con valor UUID es un problema de cardinalidad
  sin límite.
