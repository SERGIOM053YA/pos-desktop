import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/**
 * Bloque 4C: almacén de secretos. En Electron lo implementa `safeStorage` (DPAPI en Windows): el archivo
 * solo lo puede descifrar el mismo usuario de Windows en el mismo equipo. En pruebas se inyecta otro.
 */
export interface SecretStore {
  isAvailable(): boolean
  encrypt(plain: string): Buffer
  decrypt(data: Buffer): string
}

/** Subconjunto de `electron.safeStorage` que se usa (inyectable para pruebas de main.ts). */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plain: string): Buffer
  decryptString(data: Buffer): string
}

export function safeStorageSecretStore(safeStorage: SafeStorageLike | null | undefined): SecretStore {
  return {
    isAvailable: () => {
      try {
        return Boolean(safeStorage?.isEncryptionAvailable())
      } catch {
        return false
      }
    },
    encrypt: (plain) => {
      if (!safeStorage?.isEncryptionAvailable()) throw new Error('Cifrado del sistema no disponible')
      return safeStorage.encryptString(plain)
    },
    decrypt: (data) => {
      if (!safeStorage?.isEncryptionAvailable()) throw new Error('Cifrado del sistema no disponible')
      return safeStorage.decryptString(data)
    }
  }
}

/** Configuración completa de la nube. Solo vive cifrada en disco y en memoria del Main Process. */
export interface CloudConfig {
  url: string
  username: string
  password: string
  passphrase: string
  autoUpload: boolean
  remoteRetention: number
  allowPrivateNetwork: boolean
}

const MAGIC = 'POSCLOUD1:'

/**
 * Guarda la configuración (URL, usuario, contraseña de aplicación y frase de cifrado) en
 * `<userData>/cloud-backup.bin`, cifrada con el almacén de secretos. Nunca en `app_settings` ni en
 * texto plano: sin cifrado del sistema disponible no se guarda nada.
 */
export class CloudConfigStore {
  private cache: CloudConfig | null | undefined = undefined

  constructor(
    private readonly file: string,
    private readonly secrets: SecretStore
  ) {}

  available(): boolean {
    return this.secrets.isAvailable()
  }

  load(): CloudConfig | null {
    if (this.cache !== undefined) return this.cache
    this.cache = null
    if (!existsSync(this.file) || !this.secrets.isAvailable()) return null
    try {
      const text = this.secrets.decrypt(readFileSync(this.file))
      if (!text.startsWith(MAGIC)) return null
      const data = JSON.parse(text.slice(MAGIC.length)) as Partial<CloudConfig>
      if (
        typeof data.url === 'string' &&
        typeof data.username === 'string' &&
        typeof data.password === 'string' &&
        typeof data.passphrase === 'string' &&
        typeof data.autoUpload === 'boolean' &&
        typeof data.remoteRetention === 'number' &&
        typeof data.allowPrivateNetwork === 'boolean'
      ) {
        this.cache = data as CloudConfig
      }
    } catch {
      // Archivo de otro usuario/equipo o dañado: se trata como sin configurar.
    }
    return this.cache
  }

  save(config: CloudConfig): void {
    if (!this.secrets.isAvailable()) throw new Error('El cifrado del sistema no está disponible')
    const data = this.secrets.encrypt(MAGIC + JSON.stringify(config))
    mkdirSync(dirname(this.file), { recursive: true })
    const tmp = `${this.file}.tmp`
    writeFileSync(tmp, data)
    renameSync(tmp, this.file)
    this.cache = { ...config }
  }

  clear(): void {
    rmSync(this.file, { force: true })
    this.cache = null
  }
}
