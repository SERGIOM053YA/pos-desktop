import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '@shared/ipc'
import { openDatabase, runMigrations } from '../../electron/database/connection'
import { seedDatabase } from '../../electron/database/seed'
import { FixedClock } from '../../electron/lib/time'
import { createServices } from '../../electron/services'
import { CloudConfigStore, safeStorageSecretStore, type SafeStorageLike } from '../../electron/services/cloud-config'
import { fastHasher, MIGRATIONS, SUPERADMIN } from '../helpers/test-app'
import { makeTempDir, openFilesUnder, removeTempDir, withFsRetries } from '../helpers/temp-dir'

/**
 * Pruebas del cableado real de electron/main.ts y electron/printing/ticket-printer.ts con un módulo
 * `electron` simulado. Si alguien revierte BE-001 o BE-002 en esos archivos, estas pruebas fallan.
 */

const PROJECT_ROOT = resolve(__dirname, '../..')

interface FakeWindow {
  destroyed: boolean
  printOptions: unknown[]
  onPrint: ((cb: (success: boolean, reason: string) => void) => void) | null
}

function fakeElectron(userData: string, safe: SafeStorageLike | null = null) {
  const calls = {
    quit: 0,
    exits: [] as number[],
    errorBoxes: [] as string[],
    handled: [] as string[],
    windows: [] as FakeWindow[],
    menu: 0,
    hardened: 0,
    // Bloque 4A: protocolo pos-media y filtro de peticiones.
    schemes: [] as Array<{ scheme: string; privileges: Record<string, boolean> }>,
    protocols: new Map<string, (request: Request) => Promise<Response>>(),
    beforeRequest: null as null | ((details: { url: string; webContentsId?: number }, cb: (r: { cancel: boolean }) => void) => void)
  }
  let printBehavior: FakeWindow['onPrint'] = null
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  const app = {
    isPackaged: false,
    getPath: () => userData,
    getAppPath: () => PROJECT_ROOT,
    requestSingleInstanceLock: () => true,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener])
      return app
    },
    whenReady: () => Promise.resolve(),
    quit: () => {
      calls.quit++
    },
    exit: (code: number) => {
      calls.exits.push(code)
    }
  }
  class BrowserWindow {
    private state: FakeWindow = { destroyed: false, printOptions: [], onPrint: printBehavior }
    webContents = {
      id: 1,
      setWindowOpenHandler: () => {},
      on: () => {},
      getURL: () => '',
      getPrintersAsync: async () => [],
      print: (options: unknown, cb: (success: boolean, reason: string) => void) => {
        this.state.printOptions.push(options)
        this.state.onPrint?.(cb)
      }
    }
    constructor() {
      calls.windows.push(this.state)
    }
    once() {}
    on() {}
    isMinimized() {
      return false
    }
    async loadFile() {}
    async loadURL() {}
    isDestroyed() {
      return this.state.destroyed
    }
    destroy() {
      this.state.destroyed = true
    }
  }
  const module = {
    app,
    BrowserWindow,
    dialog: { showErrorBox: (_title: string, message: string) => calls.errorBoxes.push(message) },
    ipcMain: { handle: (channel: string) => calls.handled.push(channel) },
    Menu: { setApplicationMenu: () => calls.menu++ },
    protocol: {
      registerSchemesAsPrivileged: (schemes: typeof calls.schemes) => calls.schemes.push(...schemes),
      handle: (scheme: string, handler: (request: Request) => Promise<Response>) => calls.protocols.set(scheme, handler)
    },
    // Bloque 4C: almacén seguro de credenciales (aquí no disponible, como en un Linux sin llavero).
    safeStorage: safe ?? {
      isEncryptionAvailable: () => false,
      encryptString: () => {
        throw new Error('no disponible')
      },
      decryptString: () => {
        throw new Error('no disponible')
      }
    },
    session: {
      defaultSession: {
        setPermissionRequestHandler: () => calls.hardened++,
        setPermissionCheckHandler: () => {},
        webRequest: {
          onBeforeRequest: (fn: NonNullable<typeof calls.beforeRequest>) => {
            calls.beforeRequest = fn
          }
        }
      }
    }
  }
  return {
    module,
    calls,
    /** Simula el cierre de Electron: ejecuta los listeners `before-quit` que registró main.ts. */
    quit: () => {
      for (const listener of listeners.get('before-quit') ?? []) listener()
    },
    /** Igual, pero con el evento que Electron pasa (permite detener el cierre). */
    quitWith: (event: { preventDefault(): void }) => {
      for (const listener of listeners.get('before-quit') ?? []) listener(event)
    },
    listenerCount: (event: string) => listeners.get(event)?.length ?? 0,
    setPrintBehavior: (b: FakeWindow['onPrint']) => {
      printBehavior = b
    }
  }
}

let dir: string
let active: ReturnType<typeof fakeElectron> | null = null
beforeEach(() => {
  dir = makeTempDir('pos-main-')
  vi.resetModules()
})
afterEach(() => {
  // TEST-003: main.ts abrió la base en `dir`; se cierra como lo hace Electron (before-quit) antes
  // de borrar. removeTempDir falla si aún queda un descriptor (en Windows sería EPERM).
  active?.quit()
  active = null
  vi.doUnmock('electron')
  vi.doUnmock('../../electron/services/exit-backup')
  vi.doUnmock('../../electron/database/connection')
  vi.useRealTimers()
  removeTempDir(dir)
})

function mockElectron(fake: ReturnType<typeof fakeElectron>) {
  active = fake
  vi.doMock('electron', () => fake.module)
}

const flush = () => new Promise((r) => setTimeout(r, 50))
const channelCount = Object.values(IPC).flatMap((g) => Object.values(g)).length

describe('BE-001 en electron/main.ts', () => {
  it('con una base sana registra todos los canales IPC y abre la ventana', async () => {
    const fake = fakeElectron(dir)
    mockElectron(fake)
    await import('../../electron/main')
    await flush()
    expect(fake.calls.errorBoxes).toEqual([])
    expect(fake.calls.quit).toBe(0)
    expect(fake.calls.handled).toHaveLength(channelCount)
    expect(fake.calls.windows).toHaveLength(1)
    expect(fake.calls.hardened).toBe(1)

    // TEST-003 / DB-002: mientras corre, la base está abierta; before-quit la cierra, vuelca el WAL
    // y libera el archivo. Un segundo before-quit no falla.
    const dbFile = join(dir, 'pos_database.sqlite')
    // La revisión de descriptores solo existe en Linux; en Windows la hacen el WAL vacío y el
    // renombrado de abajo (EBUSY/EPERM si el archivo siguiera abierto).
    if (process.platform === 'linux') expect(openFilesUnder(dir)).toContain(dbFile)
    expect(fake.listenerCount('before-quit')).toBe(1)
    fake.quit()
    expect(openFilesUnder(dir)).toEqual([])
    expect(!existsSync(`${dbFile}-wal`) || statSync(`${dbFile}-wal`).size === 0).toBe(true)
    // Liberado de verdad: se puede renombrar (lo que haría una restauración de respaldo).
    withFsRetries(() => renameSync(dbFile, `${dbFile}.respaldo`))
    expect(() => fake.quit()).not.toThrow()
  })

  it('Bloque 4A: registra pos-media como esquema seguro, lo atiende solo desde product-images y el filtro solo deja pasar ese host', async () => {
    const imagesDir = join(dir, 'product-images')
    mkdirSync(imagesDir)
    const name = '0f8fad5b-d9cb-469f-a165-70867728950e.png'
    writeFileSync(join(imagesDir, name), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]))
    // Una imagen huérfana (elegida y nunca guardada) se limpia al arrancar.
    const orphan = '1b4e28ba-2fa1-41d2-883f-0016d3cca427.webp'
    writeFileSync(join(imagesDir, orphan), 'x')
    const fake = fakeElectron(dir)
    mockElectron(fake)
    await import('../../electron/main')
    await flush()
    expect(fake.calls.schemes).toEqual([
      {
        scheme: 'pos-media',
        privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false, stream: false, bypassCSP: false }
      }
    ])
    const handler = fake.calls.protocols.get('pos-media')!
    expect([...fake.calls.protocols.keys()]).toEqual(['pos-media'])
    // Las imágenes no las referencia ningún producto: pasaron a la cuarentena (no se sirven).
    expect(readdirSync(imagesDir)).toEqual(['.huerfanas'])
    expect(readdirSync(join(imagesDir, '.huerfanas')).sort()).toEqual([name, orphan].sort())
    expect((await handler(new Request(`pos-media://product/${orphan}`))).status).toBe(404)
    expect((await handler(new Request('pos-media://product/.huerfanas/' + orphan))).status).toBe(404)
    writeFileSync(join(imagesDir, name), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2]))
    expect((await handler(new Request(`pos-media://product/${name}`))).status).toBe(200)
    expect((await handler(new Request('pos-media://product/..%2Fpos_database.sqlite'))).status).toBe(404)
    expect((await handler(new Request('pos-media://product/../pos_database.sqlite'))).status).toBe(404)

    const decide = (url: string) => {
      let cancel: boolean | null = null
      fake.calls.beforeRequest!({ url }, (r) => (cancel = r.cancel))
      return cancel
    }
    expect(decide(`pos-media://product/${name}`)).toBe(false)
    expect(decide('pos-media://otro/x.png')).toBe(true)
    expect(decide('pos-media://product.evil/x.png')).toBe(true)
    expect(decide('https://example.com/x.png')).toBe(true)
  })

  it('Bloque 4A: la CSP de producción solo agrega pos-media: a img-src', () => {
    const config = readFileSync(join(PROJECT_ROOT, 'electron.vite.config.mts'), 'utf8')
    expect(config).toContain(`"img-src 'self' data: blob: pos-media:"`)
    // Fuera de comentarios, pos-media aparece una sola vez: en img-src.
    const code = config.replace(/\/\/.*$/gm, '')
    expect(code.match(/pos-media/g)).toHaveLength(1)
    for (const directive of [`"default-src 'self'"`, `"script-src 'self'"`, `"connect-src 'none'"`, `"object-src 'none'"`, `"frame-src 'none'"`]) {
      expect(config).toContain(directive)
    }
  })

  it('RF-014: después del asistente, before-quit detiene el cierre, respalda y vuelve a pedir la salida', async () => {
    const file = join(dir, 'pos_database.sqlite')
    const h = openDatabase(file)
    runMigrations(h, MIGRATIONS)
    seedDatabase(h, '2026-12-09T18:00:00.000Z')
    await createServices(h, new FixedClock('2026-12-09T18:00:00.000Z'), fastHasher).auth.createInitialSuperadmin(SUPERADMIN)
    h.close()

    const fake = fakeElectron(dir)
    mockElectron(fake)
    await import('../../electron/main')
    await flush()
    expect(fake.calls.windows).toHaveLength(1)
    let prevented = 0
    fake.quitWith({ preventDefault: () => prevented++ })
    expect(prevented).toBe(1)
    for (let i = 0; i < 100 && fake.calls.quit === 0; i++) await flush()
    expect(fake.calls.quit).toBe(1)
    const backupsDir = join(dir, 'POS Desktop', 'Respaldos')
    expect(readdirSync(backupsDir).filter((f) => f.endsWith('-on_exit.sqlite'))).toHaveLength(1)
    // El segundo before-quit (el que pidió app.quit) ya no respalda: solo cierra.
    fake.quitWith({ preventDefault: () => prevented++ })
    expect(prevented).toBe(1)
    expect(openFilesUnder(dir)).toEqual([])
  })

  it('BE-S3-002: si el respaldo al salir agota el tiempo, termina con app.exit(0) sin cerrar la base', async () => {
    const file = join(dir, 'pos_database.sqlite')
    const h = openDatabase(file)
    runMigrations(h, MIGRATIONS)
    seedDatabase(h, '2026-12-09T18:00:00.000Z')
    await createServices(h, new FixedClock('2026-12-09T18:00:00.000Z'), fastHasher).auth.createInitialSuperadmin(SUPERADMIN)
    h.close()

    // El respaldo sigue en curso (sqlite.backup() activo) cuando vence el límite.
    vi.doMock('../../electron/services/exit-backup', () => ({ runExitBackup: async () => 'timeout' }))
    const closes: string[] = []
    vi.doMock('../../electron/database/connection', async (importOriginal) => {
      const real = await importOriginal<typeof import('../../electron/database/connection')>()
      return {
        ...real,
        openDatabase: (path: string) => {
          const handle = real.openDatabase(path)
          const close = handle.close.bind(handle)
          handle.close = () => {
            closes.push(path)
            close()
          }
          return handle
        }
      }
    })
    const fake = fakeElectron(dir)
    mockElectron(fake)
    await import('../../electron/main')
    await flush()
    expect(fake.calls.windows).toHaveLength(1)
    let prevented = 0
    fake.quitWith({ preventDefault: () => prevented++ })
    for (let i = 0; i < 100 && fake.calls.exits.length === 0; i++) await flush()
    expect(prevented).toBe(1)
    expect(fake.calls.exits).toEqual([0])
    expect(fake.calls.quit).toBe(0)
    expect(closes).toEqual([])
    // Control de la prueba: el contador sí ve los cierres de main.ts (un cierre posterior se registra).
    fake.quit()
    expect(closes).toEqual([file])
  })

  for (const outcome of ['ok', 'skipped', 'failed'] as const) {
    it(`BE-S3-002: con '${outcome}' cierra la base y pide app.quit()`, async () => {
      const file = join(dir, 'pos_database.sqlite')
      const h = openDatabase(file)
      runMigrations(h, MIGRATIONS)
      seedDatabase(h, '2026-12-09T18:00:00.000Z')
      await createServices(h, new FixedClock('2026-12-09T18:00:00.000Z'), fastHasher).auth.createInitialSuperadmin(SUPERADMIN)
      h.close()
      vi.doMock('../../electron/services/exit-backup', () => ({ runExitBackup: async () => outcome }))
      const fake = fakeElectron(dir)
      mockElectron(fake)
      await import('../../electron/main')
      await flush()
      fake.quitWith({ preventDefault: () => {} })
      for (let i = 0; i < 100 && fake.calls.quit === 0; i++) await flush()
      expect(fake.calls.quit).toBe(1)
      expect(fake.calls.exits).toEqual([])
      expect(openFilesUnder(dir)).toEqual([])
      if (process.platform !== 'linux') withFsRetries(() => renameSync(file, `${file}.liberado`))
    })
  }

  it('con una base dañada muestra el error, cierra la app y NO registra IPC ni abre ventana', async () => {
    const file = join(dir, 'pos_database.sqlite')
    const h = openDatabase(file)
    runMigrations(h, MIGRATIONS)
    seedDatabase(h, '2026-12-09T18:00:00.000Z')
    h.sqlite.pragma('foreign_keys = OFF')
    h.sqlite
      .prepare(
        `INSERT INTO inventory_batches (product_id, lot_number, qty_received, qty_available, unit_cost, received_at, expires_at, status)
         VALUES (999, 'X', 1, 1, 1, '2026-12-09T00:00:00.000Z', NULL, 'active')`
      )
      .run()
    h.close()

    const fake = fakeElectron(dir)
    mockElectron(fake)
    await import('../../electron/main')
    await flush()
    expect(fake.calls.errorBoxes).toHaveLength(1)
    expect(fake.calls.errorBoxes[0]).toMatch(/integridad/)
    expect(fake.calls.quit).toBe(1)
    expect(fake.calls.handled).toEqual([])
    expect(fake.calls.windows).toHaveLength(0)
    expect(fake.calls.hardened).toBe(0)
    // BE-006: tras abortar, el archivo dañado ya no está abierto (se puede restaurar un respaldo).
    expect(openFilesUnder(dir)).toEqual([])
  })
})

describe('BE-002 en electron/printing/ticket-printer.ts', () => {
  async function printerWith(behavior: FakeWindow['onPrint']) {
    const fake = fakeElectron(dir)
    fake.setPrintBehavior(behavior)
    mockElectron(fake)
    const { createTicketPrinter } = await import('../../electron/printing/ticket-printer')
    return { printer: createTicketPrinter(() => null), calls: fake.calls }
  }

  it('si el controlador nunca responde, rechaza a los 20 s y destruye la ventana oculta', async () => {
    const { printer, calls } = await printerWith(() => {
      // spooler colgado
    })
    vi.useFakeTimers()
    const outcome = printer.print('<p>ticket</p>', 'EPSON').then(
      () => 'resuelta',
      (e: unknown) => e
    )
    await vi.advanceTimersByTimeAsync(19_999)
    expect(calls.windows[0]!.destroyed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    // resetModules crea otra instancia de la clase: se compara por nombre y mensaje.
    expect(await outcome).toMatchObject({ name: 'PrintTimeoutError', message: expect.stringContaining('20 s') })
    expect(calls.windows).toHaveLength(1)
    expect(calls.windows[0]!.destroyed).toBe(true)
  })

  it('éxito, cancelación y error del controlador: siempre destruye la ventana', async () => {
    const ok = await printerWith((cb) => cb(true, ''))
    await expect(ok.printer.print('<p>a</p>', 'EPSON')).resolves.toBeUndefined()
    expect(ok.calls.windows[0]).toMatchObject({ destroyed: true, printOptions: [expect.objectContaining({ silent: true, deviceName: 'EPSON' })] })

    vi.resetModules()
    const cancel = await printerWith((cb) => cb(false, 'cancelled'))
    await expect(cancel.printer.print('<p>a</p>', null)).resolves.toBeUndefined()
    expect(cancel.calls.windows[0]).toMatchObject({ destroyed: true, printOptions: [expect.objectContaining({ silent: false })] })

    vi.resetModules()
    const offline = await printerWith((cb) => cb(false, 'Printer offline'))
    await expect(offline.printer.print('<p>a</p>', 'EPSON')).rejects.toThrow('Printer offline')
    expect(offline.calls.windows[0]!.destroyed).toBe(true)
  })

  it('Bloque 4A: pageSize de 58 mm, 80 mm y Carta; márgenes en cero en rollo y conserva el límite de 20 s', async () => {
    const cases = [
      { options: { pageSize: { width: 58_000, height: 120_000 } }, margin: 'none' },
      { options: { pageSize: { width: 80_000, height: 140_000 } }, margin: 'none' },
      { options: { pageSize: 'Letter' as const }, margin: 'default' }
    ]
    for (const c of cases) {
      vi.resetModules()
      const { printer, calls } = await printerWith((cb) => cb(true, ''))
      await expect(printer.print('<p>a</p>', 'EPSON', c.options)).resolves.toBeUndefined()
      expect(calls.windows[0]!.printOptions).toEqual([
        { silent: true, deviceName: 'EPSON', printBackground: false, margins: { marginType: c.margin }, pageSize: c.options.pageSize }
      ])
      expect(calls.windows[0]!.destroyed).toBe(true)
    }
    // Sin opciones (llamadas anteriores): no envía pageSize.
    vi.resetModules()
    const legacy = await printerWith((cb) => cb(true, ''))
    await legacy.printer.print('<p>a</p>', 'EPSON')
    expect(legacy.calls.windows[0]!.printOptions[0]).not.toHaveProperty('pageSize')

    // Con Carta y spooler colgado sigue rechazando a los 20 s y destruyendo la ventana.
    vi.resetModules()
    const hung = await printerWith(() => {})
    vi.useFakeTimers()
    const outcome = hung.printer.print('<p>a</p>', 'EPSON', { pageSize: 'Letter' }).then(
      () => 'resuelta',
      (e: unknown) => e
    )
    await vi.advanceTimersByTimeAsync(19_999)
    expect(hung.calls.windows[0]!.destroyed).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(await outcome).toMatchObject({ name: 'PrintTimeoutError' })
    expect(hung.calls.windows[0]!.destroyed).toBe(true)
  })

  it('list() sin ventana principal devuelve []', async () => {
    const { printer } = await printerWith(null)
    await expect(printer.list()).resolves.toEqual([])
  })
})

describe('Bloque 4C en electron/main.ts', () => {
  /** safeStorage simulado: reversible pero no texto plano (como DPAPI para el mismo usuario). */
  const fakeSafe: SafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(Buffer.from(plain, 'utf8').map((b) => b ^ 0x5a)),
    decryptString: (data) => Buffer.from(data.map((b) => b ^ 0x5a)).toString('utf8')
  }

  it('el filtro de red abre solo el origen HTTPS exacto del WebDAV y solo para Main; licencia y huella en userData', async () => {
    new CloudConfigStore(join(dir, 'cloud-backup.bin'), safeStorageSecretStore(fakeSafe)).save({
      url: 'https://nube.ejemplo.mx/remote.php/dav/files/tienda/',
      username: 'tienda',
      password: 'secreto-app',
      passphrase: 'frase secreta larga',
      autoUpload: false,
      remoteRetention: 10,
      allowPrivateNetwork: false
    })
    expect(readFileSync(join(dir, 'cloud-backup.bin')).includes(Buffer.from('secreto-app'))).toBe(false)
    const fake = fakeElectron(dir, fakeSafe)
    mockElectron(fake)
    await import('../../electron/main')
    await flush()
    expect(fake.calls.errorBoxes).toEqual([])
    expect(fake.calls.handled).toHaveLength(channelCount)
    expect(fake.calls.handled).toEqual(expect.arrayContaining([IPC.license.status, IPC.license.activate, IPC.cloud.upload]))
    const decide = (url: string, webContentsId?: number) => {
      let cancel: boolean | null = null
      fake.calls.beforeRequest!({ url, webContentsId }, (r) => (cancel = r.cancel))
      return cancel
    }
    expect(decide('https://nube.ejemplo.mx/remote.php/dav/files/tienda/x')).toBe(false)
    expect(decide('https://nube.ejemplo.mx/remote.php/dav/files/tienda/x', 1)).toBe(true)
    expect(decide('http://nube.ejemplo.mx/remote.php/dav/files/tienda/x')).toBe(true)
    expect(decide('https://otro.ejemplo.mx/')).toBe(true)
    expect(decide('https://nube.ejemplo.mx.evil.com/')).toBe(true)
    // Licencia: estado de prueba creado y copiado a userData; huella persistida si no hay una del sistema.
    expect(existsSync(join(dir, 'license-state.json'))).toBe(true)
    const mirror = JSON.parse(readFileSync(join(dir, 'license-state.json'), 'utf8')) as { machineId: string }
    expect(mirror.machineId).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/)
  })

  it('al salir con subida automática y servidor inalcanzable, igual respalda localmente y cierra', async () => {
    const file = join(dir, 'pos_database.sqlite')
    const h = openDatabase(file)
    runMigrations(h, MIGRATIONS)
    seedDatabase(h, '2026-12-09T18:00:00.000Z')
    await createServices(h, new FixedClock('2026-12-09T18:00:00.000Z'), fastHasher).auth.createInitialSuperadmin(SUPERADMIN)
    h.close()
    new CloudConfigStore(join(dir, 'cloud-backup.bin'), safeStorageSecretStore(fakeSafe)).save({
      url: 'https://127.0.0.1:9/dav/',
      username: 'tienda',
      password: 'secreto-app',
      passphrase: 'frase secreta larga',
      autoUpload: true,
      remoteRetention: 10,
      allowPrivateNetwork: true
    })
    const fake = fakeElectron(dir, fakeSafe)
    mockElectron(fake)
    await import('../../electron/main')
    await flush()
    fake.quitWith({ preventDefault: () => {} })
    for (let i = 0; i < 200 && fake.calls.quit === 0; i++) await flush()
    expect(fake.calls.quit).toBe(1)
    expect(fake.calls.exits).toEqual([])
    expect(readdirSync(join(dir, 'POS Desktop', 'Respaldos')).filter((f) => f.endsWith('-on_exit.sqlite'))).toHaveLength(1)
    expect(openFilesUnder(dir)).toEqual([])
  })
})
