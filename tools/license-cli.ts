/**
 * Bloque 4C: herramienta del DUEÑO para generar llaves y emitir licencias. NUNCA se empaqueta en el
 * instalador (electron-builder.yml la excluye junto con cualquier .pem) y no la importa la aplicación.
 *
 * Uso (Node 22.6+; en Node 23.6+ no hace falta la bandera):
 *   npm run license -- keygen --out <carpeta> [--embed electron/services/license-public-key.ts]
 *   npm run license -- issue --key <private.pem> --type owner_permanent|monthly|annual --machine <huella>
 *                            --customer "<nombre>" [--days <n>] [--expires <AAAA-MM-DD>]
 *   npm run license -- issue --key <private.pem> --type clock_reset --machine <huella> --customer "<nombre>"
 *   npm run license -- verify --pub <public.pem> --token <token> [--machine <huella>]
 *
 * Si la variable de entorno LICENSE_KEY_PASSPHRASE está definida, keygen cifra la llave privada con ella
 * (PKCS#8 + AES-256-CBC) e issue la usa para abrirla. Así una copia robada del .pem no basta para emitir.
 */
import { generateKeyPairSync } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  CLOCK_RESET_MAX_MS,
  TOKEN_TYPES,
  loadPublicKey,
  MACHINE_ID_PATTERN,
  normalizeMachineId,
  verifyLicense,
  type LicensePayload,
  type TokenType
} from '../electron/services/license-token.ts'
import { loadPrivateKey, newLicenseId, signLicense } from './license-signer.ts'

export interface CliIo {
  out(line: string): void
  err(line: string): void
  /** Reloj inyectable para pruebas. */
  now(): Date
  /** Frase de la llave privada (LICENSE_KEY_PASSPHRASE); vacía o ausente = llave sin cifrar. */
  keyPassphrase?: string
}

const DAY_MS = 24 * 60 * 60 * 1000
const DEFAULT_DAYS = { monthly: 30, annual: 365 } as const
/** Un ajuste de reloj sirve 48 h desde que se emite (el límite duro que acepta la app es CLOCK_RESET_MAX_MS). */
const CLOCK_RESET_WINDOW_MS = 48 * 60 * 60 * 1000

class UsageError extends Error {}

function parseArgs(argv: string[]): Map<string, string> {
  const args = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i]!
    if (!key.startsWith('--')) throw new UsageError(`Argumento inesperado: ${key}`)
    const value = argv[i + 1]
    if (value === undefined || value.startsWith('--')) throw new UsageError(`Falta el valor de ${key}`)
    if (args.has(key)) throw new UsageError(`${key} repetido`)
    args.set(key, value)
    i++
  }
  return args
}

const need = (args: Map<string, string>, key: string) => {
  const value = args.get(key)
  if (value === undefined || value.trim() === '') throw new UsageError(`Falta ${key}`)
  return value
}

function only(args: Map<string, string>, allowed: string[]): void {
  for (const key of args.keys()) if (!allowed.includes(key)) throw new UsageError(`Opción desconocida: ${key}`)
}

/** Contenido de electron/services/license-public-key.ts para una llave pública. */
export function publicKeyModule(pem: string): string {
  return `/**
 * Bloque 4C: llave PÚBLICA Ed25519 con la que la aplicación verifica las licencias. Es lo único del par
 * que viaja en el instalador; la llave privada vive solo en la computadora del dueño y nunca en este
 * repositorio.
 *
 * Generada con: npm run license -- keygen --out <carpeta-segura> --embed electron/services/license-public-key.ts
 */
export const LICENSE_PUBLIC_KEY_PEM = \`${pem.trim()}
\`
`
}

function keygen(args: Map<string, string>, io: CliIo): void {
  only(args, ['--out', '--embed'])
  const dir = resolve(need(args, '--out'))
  const privatePath = join(dir, 'private.pem')
  const publicPath = join(dir, 'public.pem')
  if (existsSync(privatePath) || existsSync(publicPath)) {
    throw new UsageError(`Ya existe un par de llaves en ${dir}; no se sobrescribe (perderías la llave con la que emitiste licencias)`)
  }
  const passphrase = io.keyPassphrase ?? ''
  if (passphrase !== '' && passphrase.length < 12) throw new UsageError('LICENSE_KEY_PASSPHRASE debe tener al menos 12 caracteres')
  mkdirSync(dir, { recursive: true })
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privatePem = (
    passphrase === ''
      ? privateKey.export({ type: 'pkcs8', format: 'pem' })
      : privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase })
  ).toString()
  writeFileSync(privatePath, privatePem, { mode: 0o600, flag: 'wx' })
  writeFileSync(publicPath, publicPem, { flag: 'wx' })
  io.out(`Llave privada: ${privatePath}  (guárdala fuera del repositorio y con respaldo; quien la tenga puede emitir licencias)`)
  if (passphrase === '') io.out('Aviso: la llave privada quedó SIN frase. Define LICENSE_KEY_PASSPHRASE para cifrarla.')
  io.out(`Llave pública: ${publicPath}`)
  const embed = args.get('--embed')
  if (embed) {
    writeFileSync(resolve(embed), publicKeyModule(publicPem), 'utf8')
    io.out(`Llave pública embebida en ${resolve(embed)}. Vuelve a compilar el instalador.`)
  } else {
    io.out('Constante para electron/services/license-public-key.ts:')
    io.out(publicKeyModule(publicPem))
  }
}

function endOfDay(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new UsageError('--expires debe ser AAAA-MM-DD')
  const iso = `${date}T23:59:59.000Z`
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new UsageError('--expires no es una fecha válida')
  return parsed.toISOString()
}

function issue(args: Map<string, string>, io: CliIo): void {
  only(args, ['--key', '--type', '--machine', '--customer', '--days', '--expires'])
  const type = need(args, '--type')
  if (!(TOKEN_TYPES as readonly string[]).includes(type)) throw new UsageError(`--type debe ser uno de: ${TOKEN_TYPES.join(', ')}`)
  const machineId = normalizeMachineId(need(args, '--machine'))
  if (!MACHINE_ID_PATTERN.test(machineId)) throw new UsageError('--machine no es una huella válida (formato XXXX-XXXX-XXXX-XXXX-XXXX)')
  const customer = need(args, '--customer').trim()
  const privateKey = loadPrivateKey(readFileSync(resolve(need(args, '--key')), 'utf8'), io.keyPassphrase)
  const now = io.now()
  const issuedAt = new Date(Math.floor(now.getTime() / 1000) * 1000).toISOString()
  let expiresAt: string | null = null
  if (type === 'owner_permanent' || type === 'clock_reset') {
    if (args.has('--days') || args.has('--expires')) throw new UsageError(`${type} no lleva --days ni --expires`)
    if (type === 'clock_reset') expiresAt = new Date(Date.parse(issuedAt) + Math.min(CLOCK_RESET_WINDOW_MS, CLOCK_RESET_MAX_MS)).toISOString()
  } else {
    if (args.has('--days') && args.has('--expires')) throw new UsageError('Usa --days o --expires, no ambos')
    if (args.has('--expires')) {
      expiresAt = endOfDay(args.get('--expires')!)
    } else {
      const daysText = args.get('--days') ?? String(DEFAULT_DAYS[type as 'monthly' | 'annual'])
      if (!/^\d{1,4}$/.test(daysText) || Number(daysText) < 1 || Number(daysText) > 3660) throw new UsageError('--days debe ser un entero entre 1 y 3660')
      expiresAt = new Date(Date.parse(issuedAt) + Number(daysText) * DAY_MS).toISOString()
    }
    if (Date.parse(expiresAt) <= Date.parse(issuedAt)) throw new UsageError('La fecha de vencimiento ya pasó')
  }
  const payload: LicensePayload = { v: 1, id: newLicenseId(), type: type as TokenType, machineId, customer, issuedAt, expiresAt }
  const token = signLicense(payload, privateKey)
  io.out(token)
  const what = type === 'clock_reset' ? 'Ajuste de reloj' : `Licencia ${payload.type}`
  io.err(`${what} para «${customer}» (equipo ${machineId}), vence: ${expiresAt ?? 'nunca'}. Id: ${payload.id}`)
}

function verifyCommand(args: Map<string, string>, io: CliIo): number {
  only(args, ['--pub', '--token', '--machine'])
  const publicKey = loadPublicKey(readFileSync(resolve(need(args, '--pub')), 'utf8'))
  const machine = args.get('--machine')
  const result = verifyLicense(need(args, '--token'), publicKey, machine ? normalizeMachineId(machine) : null)
  if (!result.ok) {
    io.err(`NO VÁLIDA (${result.reason}): ${result.message}`)
    return 1
  }
  io.out('VÁLIDA')
  io.out(JSON.stringify(result.payload, null, 2))
  return 0
}

const USAGE = `Uso:
  keygen --out <carpeta> [--embed <ruta de license-public-key.ts>]
  issue  --key <private.pem> --type owner_permanent|monthly|annual|clock_reset --machine <huella> --customer "<nombre>" [--days <n>] [--expires <AAAA-MM-DD>]
  verify --pub <public.pem> --token <token> [--machine <huella>]`

/** Punto de entrada; devuelve el código de salida (0 = correcto). */
export function runCli(argv: string[], io: CliIo): number {
  const [command, ...rest] = argv
  try {
    const args = parseArgs(rest)
    switch (command) {
      case 'keygen':
        keygen(args, io)
        return 0
      case 'issue':
        issue(args, io)
        return 0
      case 'verify':
        return verifyCommand(args, io)
      default:
        io.err(USAGE)
        return 2
    }
  } catch (error) {
    io.err(error instanceof UsageError ? `${error.message}\n${USAGE}` : `Error: ${error instanceof Error ? error.message : String(error)}`)
    return error instanceof UsageError ? 2 : 1
  }
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href
if (isMain) {
  process.exitCode = runCli(process.argv.slice(2), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    now: () => new Date(),
    keyPassphrase: process.env['LICENSE_KEY_PASSPHRASE']
  })
}
