/**
 * Bloque 4C: llave PÚBLICA Ed25519 con la que la aplicación verifica las licencias. Es lo único del par
 * que viaja en el instalador; la llave privada vive solo en la computadora del dueño y nunca en este
 * repositorio.
 *
 * Para usar tu propio par: `npm run license -- keygen --out <carpeta-segura> --embed electron/services/license-public-key.ts`
 * reemplaza este archivo con tu llave pública (ver tools/license-cli.ts). La llave privada de la llave
 * incluida aquí se descartó al generarla: hasta reemplazarla, solo funciona la prueba de 30 días.
 */
export const LICENSE_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAt255JDkjRgrujPAVlXjJW3UwwGStkJ4noXvXu7Ps4oA=
-----END PUBLIC KEY-----
`
