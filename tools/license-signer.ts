/**
 * Bloque 4C: firma de licencias. SOLO para la herramienta del dueño (tools/license-cli.ts) y las pruebas;
 * la aplicación nunca importa este archivo y electron-builder excluye toda la carpeta tools/.
 */
import { createPrivateKey, randomBytes, sign, type KeyObject } from 'node:crypto'
import { parsePayload, TOKEN_PREFIX, toB64Url, type LicensePayload } from '../electron/services/license-token.ts'

/** Carga una llave privada Ed25519 (PEM PKCS#8, cifrada o no). Lanza si no es Ed25519 o la frase no abre. */
export function loadPrivateKey(pem: string | KeyObject, passphrase?: string): KeyObject {
  let key: KeyObject
  if (typeof pem !== 'string') key = pem
  else if (pem.includes('ENCRYPTED PRIVATE KEY')) {
    if (!passphrase) throw new Error('La llave privada está cifrada: define LICENSE_KEY_PASSPHRASE')
    try {
      key = createPrivateKey({ key: pem, format: 'pem', passphrase })
    } catch {
      throw new Error('LICENSE_KEY_PASSPHRASE no abre la llave privada')
    }
  } else key = createPrivateKey(pem)
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') throw new Error('La llave privada no es Ed25519')
  return key
}

export function newLicenseId(): string {
  return toB64Url(randomBytes(12))
}

/** Firma un payload. Lo valida antes de firmar y fija el orden de las claves. */
export function signLicense(payload: LicensePayload, privateKey: string | KeyObject): string {
  const checked = parsePayload(payload)
  if (!checked) throw new Error('Datos de licencia no válidos')
  const ordered: LicensePayload = {
    v: 1,
    id: checked.id,
    type: checked.type,
    machineId: checked.machineId,
    customer: checked.customer,
    issuedAt: checked.issuedAt,
    expiresAt: checked.expiresAt
  }
  const body = `${TOKEN_PREFIX}.${toB64Url(Buffer.from(JSON.stringify(ordered), 'utf8'))}`
  const signature = sign(null, Buffer.from(body, 'ascii'), loadPrivateKey(privateKey))
  return `${body}.${toB64Url(signature)}`
}
