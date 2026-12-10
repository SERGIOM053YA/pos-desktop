import { existsSync, readdirSync, renameSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '@shared/ipc'
import { openDatabase, runMigrations } from '../../electron/database/connection'
import { seedDatabase } from '../../electron/database/seed'
import { FixedClock } from '../../electron/lib/time'
import { createServices } from '../../electron/services'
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

function fakeElectron(userData: string) {
  const calls = { quit: 0, exits: [] as number[], errorBoxes: [] as string[], handled: [] as string[], windows: [] as FakeWindow[], menu: 0, hardened: 0 }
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
    session: {
      defaultSession: {
        setPermissionRequestHandler: () => calls.hardened++,
        setPermissionCheckHandler: () => {},
        webRequest: { onBeforeRequest: () => {} }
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

  it('list() sin ventana principal devuelve []', async () => {
    const { printer } = await printerWith(null)
    await expect(printer.list()).resolves.toEqual([])
  })
})
