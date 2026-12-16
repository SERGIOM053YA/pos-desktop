import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'

/**
 * Certificado X.509 v3 autofirmado (Ed25519) armado en DER sin dependencias ni openssl, para levantar un
 * servidor HTTPS de prueba en cualquier sistema (Windows incluido). Solo vive en memoria durante la prueba.
 */
const der = (tag: number, body: Buffer): Buffer => {
  const len = body.length
  const head =
    len < 0x80 ? Buffer.from([tag, len]) : len < 0x100 ? Buffer.from([tag, 0x81, len]) : Buffer.from([tag, 0x82, len >> 8, len & 0xff])
  return Buffer.concat([head, body])
}
const seq = (...parts: Buffer[]) => der(0x30, Buffer.concat(parts))
const oid = (bytes: number[]) => der(0x06, Buffer.from(bytes))
const OID_ED25519 = oid([0x2b, 0x65, 0x70]) // 1.3.101.112
const OID_CN = oid([0x55, 0x04, 0x03]) // 2.5.4.3
const OID_SAN = oid([0x55, 0x1d, 0x11]) // 2.5.29.17
const utcTime = (d: Date) => der(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z', 'ascii'))

export function selfSignedCert(commonName = 'localhost'): { key: string; cert: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const name = seq(der(0x31, seq(OID_CN, der(0x0c, Buffer.from(commonName, 'utf8')))))
  const serial = randomBytes(8)
  serial[0] = 0x40 | (serial[0]! & 0x3f) // positivo y con codificación DER mínima
  const now = Date.now()
  const san = seq(OID_SAN, der(0x04, seq(der(0x82, Buffer.from(commonName, 'ascii')), der(0x87, Buffer.from([127, 0, 0, 1])))))
  const tbs = seq(
    der(0xa0, der(0x02, Buffer.from([2]))),
    der(0x02, serial),
    seq(OID_ED25519),
    name,
    seq(utcTime(new Date(now - 3_600_000)), utcTime(new Date(now + 86_400_000))),
    name,
    publicKey.export({ type: 'spki', format: 'der' }),
    der(0xa3, seq(san))
  )
  const signature = sign(null, tbs, privateKey)
  const certDer = seq(tbs, seq(OID_ED25519), der(0x03, Buffer.concat([Buffer.from([0]), signature])))
  const pem = `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g)!.join('\n')}\n-----END CERTIFICATE-----\n`
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), cert: pem }
}
