import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, win32 } from 'node:path'

/**
 * Bloque 4C: huella del equipo para atar las licencias.
 * Se toma un identificador estable del sistema (MachineGuid en Windows, /etc/machine-id en Linux) y se
 * reduce a SHA-256 con un prefijo de dominio: el identificador real nunca sale del equipo. Se presenta en
 * 5 grupos de 4 caracteres Crockford base32 (sin I, L, O ni U) para dictarlo o copiarlo sin errores.
 * Si no hay identificador del sistema se usa uno aleatorio guardado en userData.
 *
 * Límites conocidos (documentados, no evitables sin hardware dedicado): un administrador del equipo puede
 * cambiar MachineGuid, y las máquinas virtuales clonadas comparten el mismo valor. La huella ata la
 * licencia a una instalación de Windows, no a una placa base.
 */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const DOMAIN = 'pos-desktop/machine-id/v1\u0000'

export type MachineIdSource = 'windows' | 'linux' | 'fallback'

export function formatMachineId(raw: string): string {
  const digest = createHash('sha256').update(DOMAIN + raw.trim().toLowerCase(), 'utf8').digest()
  let bits = ''
  for (const byte of digest.subarray(0, 13)) bits += byte.toString(2).padStart(8, '0')
  let out = ''
  for (let i = 0; i < 20; i++) out += CROCKFORD[Number.parseInt(bits.slice(i * 5, i * 5 + 5), 2)]
  return out.match(/.{4}/g)!.join('-')
}

export interface MachineIdDeps {
  platform: NodeJS.Platform
  /** Lee MachineGuid del registro de Windows; null si no se pudo. */
  readWindowsGuid(): string | null
  /** Lee un archivo de texto; null si no existe o no se puede leer. */
  readText(path: string): string | null
  /** Escribe un archivo nuevo (falla si ya existe). */
  writeNew(path: string, content: string): void
}

/** reg.exe por ruta absoluta: no se resuelve por PATH ni por la carpeta actual (evita un «reg.exe» plantado). */
export function regExePath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env['SystemRoot'] ?? env['SYSTEMROOT'] ?? env['windir'] ?? 'C:\\Windows'
  return win32.join(/^[A-Za-z]:[\\/]/.test(root) ? root : 'C:\\Windows', 'System32', 'reg.exe')
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export const systemMachineIdDeps: MachineIdDeps = {
  platform: process.platform,
  readWindowsGuid: () => {
    try {
      const out = execFileSync(regExePath(), ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 5000
      })
      const match = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(out)
      return match && GUID.test(match[1]!) ? match[1]! : null
    } catch {
      return null
    }
  },
  readText: (path) => {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return null
    }
  },
  writeNew: (path, content) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content, { encoding: 'utf8', flag: 'wx' })
  }
}

/** Huella estable del equipo. `fallbackFile` vive en userData (p. ej. `<userData>/machine-id`). */
export function resolveMachineId(fallbackFile: string, deps: MachineIdDeps = systemMachineIdDeps): { machineId: string; source: MachineIdSource } {
  if (deps.platform === 'win32') {
    const guid = deps.readWindowsGuid()
    if (guid) return { machineId: formatMachineId(`win:${guid}`), source: 'windows' }
  } else if (deps.platform === 'linux') {
    for (const path of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      const id = deps.readText(path)?.trim()
      if (id && /^[0-9a-f]{32}$/i.test(id)) return { machineId: formatMachineId(`linux:${id}`), source: 'linux' }
    }
  }
  const existing = deps.readText(fallbackFile)?.trim()
  if (existing && GUID.test(existing)) return { machineId: formatMachineId(`local:${existing}`), source: 'fallback' }
  const created = randomUUID()
  try {
    deps.writeNew(fallbackFile, created)
  } catch {
    // Otra instancia lo creó primero: se usa el suyo.
    const raced = deps.readText(fallbackFile)?.trim()
    if (raced && GUID.test(raced)) return { machineId: formatMachineId(`local:${raced}`), source: 'fallback' }
  }
  return { machineId: formatMachineId(`local:${created}`), source: 'fallback' }
}
