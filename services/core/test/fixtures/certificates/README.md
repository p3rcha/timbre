# Certificados de firma de prueba

## `test-only.p12`

Un certificado RSA-2048 **autofirmado y NO PRODUCTIVO**, usado solo por el spike de
firma (`src/fiscal/signature/signature-spike.test.ts`). No guarda ningún secreto
real, por lo que se versiona a propósito como fixture de pruebas: esto **no** es una
filtración de secretos. Nunca debe usarse para firmar documentos reales de Factura
Electrónica.

- **Contraseña:** `timbre-test-only`
- **CN del sujeto y del emisor:** `TIMBRE TEST ONLY - NON-PRODUCTION - DO NOT USE`
- **Llave:** RSA 2048, SHA-256

### Regenerar

```sh
openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 7300 \
  -nodes -sha256 \
  -subj "/C=CR/O=TIMBRE NON-PRODUCTION/OU=Fiscal Signing Spike/CN=TIMBRE TEST ONLY - NON-PRODUCTION - DO NOT USE"

openssl pkcs12 -export -inkey key.pem -in cert.pem \
  -out test-only.p12 -passout pass:timbre-test-only

rm key.pem cert.pem
```
