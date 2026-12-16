/**
 * Bloque 4C: guardia del instalador. `npm run dist` la ejecuta antes de electron-builder y FALLA si
 * electron/services/license-public-key.ts sigue con la llave pública de ejemplo (cuya llave privada se
 * descartó): un instalador así no podría activar ninguna licencia comprada.
 *
 * Solución: npm run license -- keygen --out <carpeta-segura> --embed electron/services/license-public-key.ts
 * Solo para compilar un instalador de prueba a sabiendas: POS_ALLOW_PLACEHOLDER_KEY=1.
 */
import { createHash, createPublicKey } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** SHA-256 (DER SPKI) de la llave pública de ejemplo incluida en el repositorio. */
export const PLACEHOLDER_KEY_FINGERPRINT = 'f416886096f0bc2d9f3cd15a084fce68e14a823896c102add58024b0f487f9ec'

/**
 * Revisa el contenido de license-public-key.ts. Devuelve { ok, message }.
 * @param {string} source
 * @param {Record<string, string | undefined>} env
 */
export function checkLicenseKeySource(source, env = {}) {
  const match = /-----BEGIN PUBLIC KEY-----[\s\S]+?-----END PUBLIC KEY-----/.exec(source)
  if (!match) return { ok: false, message: 'license-public-key.ts no contiene una llave pública PEM' }
  let fingerprint
  try {
    const key = createPublicKey(match[0])
    if (key.asymmetricKeyType !== 'ed25519') return { ok: false, message: 'La llave pública de licencias no es Ed25519' }
    fingerprint = createHash('sha256').update(key.export({ type: 'spki', format: 'der' })).digest('hex')
  } catch {
    return { ok: false, message: 'La llave pública de licencias no es un PEM válido' }
  }
  if (fingerprint === PLACEHOLDER_KEY_FINGERPRINT) {
    if (env.POS_ALLOW_PLACEHOLDER_KEY === '1') {
      return { ok: true, message: 'AVISO: instalador con la llave de EJEMPLO (POS_ALLOW_PLACEHOLDER_KEY=1); no podrá activar licencias.' }
    }
    return {
      ok: false,
      message:
        'El instalador lleva la llave pública de EJEMPLO: ninguna licencia podría activarse.\n' +
        'Genera tu par con: npm run license -- keygen --out <carpeta-segura> --embed electron/services/license-public-key.ts'
    }
  }
  return { ok: true, message: `Llave pública de licencias OK (sha256 ${fingerprint.slice(0, 16)}…)` }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  const file = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'electron', 'services', 'license-public-key.ts')
  const result = checkLicenseKeySource(readFileSync(file, 'utf8'), process.env)
  ;(result.ok ? process.stdout : process.stderr).write(`${result.message}\n`)
  process.exitCode = result.ok ? 0 : 1
}
