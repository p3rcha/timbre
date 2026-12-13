# Política de seguridad

Timbre firma documentos fiscales y guarda certificados de firma, claves de API y credenciales de Hacienda. Un fallo de seguridad aquí puede afectar a contribuyentes reales, así que tomamos los reportes en serio.

## Cómo reportar una vulnerabilidad

**No abras un issue público.** Usá el reporte privado de GitHub:

1. Ve a la pestaña **Security** de este repositorio.
2. Elegí **Report a vulnerability**.
3. Describí el problema, cómo reproducirlo y qué impacto crees que tiene.

Solo quienes mantienen el proyecto ven ese reporte.

Incluí lo necesario para reproducirlo, pero **nunca** adjuntes certificados reales, PIN, contraseñas del IdP de Hacienda ni claves de API de producción. Si tu prueba necesita un certificado, usá uno de prueba autofirmado.

## Qué esperar

| Paso | Plazo objetivo |
| --- | --- |
| Acuse de recibo | 3 días hábiles |
| Primera evaluación (¿es válido? ¿qué gravedad?) | 7 días hábiles |
| Corrección o plan de mitigación | Según gravedad; lo comunicamos en el mismo reporte |

Cuando haya corrección, publicamos un aviso de seguridad y te damos crédito si querés. Pedimos que no divulgues el problema hasta que exista una versión corregida o hayamos acordado una fecha contigo.

## Versiones con soporte

Solo se corrige la rama `main` y la última versión publicada.

## Qué es una vulnerabilidad

Algunos ejemplos que nos interesan especialmente:

- Acceso a datos o documentos de otro proyecto o inquilino (`tenant isolation`).
- Fuga o descifrado de certificados, PIN, credenciales de Hacienda o claves de API.
- Falsificación o repetición de webhooks, o forma de eludir la verificación de la firma.
- SSRF a través de las URL de webhook, o cualquier forma de llegar a la red interna.
- Firma o envío de un documento sin autorización, o alteración de uno ya aceptado.
- Elusión de la autenticación por clave de API o de la autenticación del plano de control.

Un bug fiscal que *no* tiene impacto de seguridad (por ejemplo un cálculo de impuesto incorrecto) va como issue normal.

## Fuera de alcance

- Hallazgos de escáneres automáticos sin una explicación de impacto real.
- Falta de cabeceras o configuraciones en una instalación de desarrollo local (`.env.example` es solo para desarrollo).
- Ataques que requieren acceso físico o control previo de la máquina del operador.
