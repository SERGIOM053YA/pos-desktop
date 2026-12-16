import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  protocol,
  safeStorage,
  session as electronSession,
  type OpenDialogOptions,
  type SaveDialogOptions
} from 'electron'
import { safeFileName } from '@shared/file-name'
import { MEDIA_SCHEME } from '@shared/product-image'
import { openDatabase, runMigrations, schemaVersion, type DatabaseHandle } from './database/connection'
import { seedDatabase } from './database/seed'
import { bootstrap } from './bootstrap'
import { registerIpc } from './ipc'
import { createFileLogger } from './lib/logger'
import { createTicketPrinter } from './printing/ticket-printer'
import { systemClock } from './lib/time'
import { createServices, type Services } from './services'
import type { SystemActions } from './ipc/handler'
import { CloudConfigStore, safeStorageSecretStore } from './services/cloud-config'
import { runExitBackup } from './services/exit-backup'
import { writeExportFile } from './services/export-file'
import { LICENSE_PUBLIC_KEY_PEM } from './services/license-public-key'
import { resolveMachineId } from './services/machine-id'
import { createMediaHandler, MEDIA_SCHEME_PRIVILEGES } from './services/media-protocol'
import { isRequestAllowed } from './services/network-policy'
import { createArgon2Hasher } from './services/password'
import { ProductImageStore } from './services/product-image.service'
import { SessionManager } from './session'

const isDev = !app.isPackaged && Boolean(process.env.ELECTRON_RENDERER_URL)
const logger = createFileLogger(join(app.getPath('userData'), 'logs'))

let mainWindow: BrowserWindow | null = null
let database: DatabaseHandle | null = null
let appServices: Services | null = null
let appSession: SessionManager | null = null
/** El respaldo al cerrar ya se intentó (o no aplica): el siguiente before-quit cierra de verdad. */
let exitBackupDone = false
const EXIT_BACKUP_TIMEOUT_MS = 60_000

// Bloque 4A: el esquema de imágenes debe registrarse antes de que la app esté lista.
protocol.registerSchemesAsPrivileged([MEDIA_SCHEME_PRIVILEGES])

// Una sola terminal por instalación: una segunda instancia solo enfoca la ventana existente.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }
  })
  app.whenReady().then(start).catch((error) => {
    logger.error('Fallo al iniciar', error)
    dialog.showErrorBox('POS Desktop', 'No se pudo iniciar la aplicación. Revisa la bitácora en la carpeta de datos.')
    app.quit()
  })
}

function migrationsFolder(): string {
  return app.isPackaged ? join(process.resourcesPath, 'migrations') : join(app.getAppPath(), 'electron', 'database', 'migrations')
}

function start(): void {
  const dbFile = join(app.getPath('userData'), 'pos_database.sqlite')
  database = bootstrap({
    logger,
    open: () => openDatabase(dbFile),
    migrate: (handle) => runMigrations(handle, migrationsFolder()),
    seed: (handle) => {
      seedDatabase(handle, systemClock.now().toISOString())
      logger.info(`Esquema ${schemaVersion(handle.sqlite)}`)
    },
    // RNF-004 / BE-001: con una base dañada no se registra IPC ni se abre el POS.
    abort: () => {
      dialog.showErrorBox(
        'POS Desktop',
        `La base de datos no se pudo abrir o presenta problemas de integridad. La aplicación no se abrirá para no agravar el daño.\n\nRestaura un respaldo o contacta a soporte. Archivo: ${dbFile}`
      )
      app.quit()
    },
    launch: (handle) => {
      const userData = app.getPath('userData')
      const productImagesDir = join(userData, 'product-images')
      // Bloque 4C: huella del equipo, licencia (llave pública embebida, copia del estado en userData) y nube
      // (credenciales cifradas con safeStorage/DPAPI en userData, nunca en la base).
      const { machineId } = resolveMachineId(join(userData, 'machine-id'))
      const services = createServices(
        handle,
        systemClock,
        createArgon2Hasher(),
        { dbFile, defaultDirectory: join(app.getPath('documents'), 'POS Desktop', 'Respaldos') },
        { productImagesDir },
        {
          license: { machineId, publicKeyPem: LICENSE_PUBLIC_KEY_PEM, mirrorFile: join(userData, 'license-state.json') },
          cloud: {
            store: new CloudConfigStore(join(userData, 'cloud-backup.bin'), safeStorageSecretStore(safeStorage)),
            workDir: join(userData, 'cloud-work'),
            machineId,
            logger
          }
        }
      )
      appServices = services
      services.license.initialize()
      const session = new SessionManager(systemClock, () => services.settings.get('auth.idle_timeout_minutes'))
      appSession = session
      const printer = createTicketPrinter(() => mainWindow?.webContents ?? null)
      const system: SystemActions = {
        pickBackupFile: async () => {
          const options: OpenDialogOptions = {
            title: 'Elegir respaldo de POS Desktop',
            properties: ['openFile'],
            filters: [{ name: 'Respaldo de POS Desktop', extensions: ['sqlite', 'db'] }]
          }
          const picked = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
          return picked.canceled ? null : (picked.filePaths[0] ?? null)
        },
        saveTextFile: async (suggestedName, content) => {
          const options: SaveDialogOptions = {
            title: 'Guardar reporte',
            defaultPath: join(app.getPath('documents'), suggestedName),
            filters: [{ name: 'CSV (Excel)', extensions: ['csv'] }]
          }
          const picked = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
          if (picked.canceled || !picked.filePath) return null
          writeFileSync(picked.filePath, content, 'utf8')
          return picked.filePath
        },
        pickImageFile: async () => {
          const options: OpenDialogOptions = {
            title: 'Elegir imagen del producto',
            properties: ['openFile'],
            filters: [{ name: 'Imágenes (PNG, JPG, WebP)', extensions: ['png', 'jpg', 'jpeg', 'webp'] }]
          }
          const picked = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
          return picked.canceled ? null : (picked.filePaths[0] ?? null)
        },
        saveExcelFile: async (suggestedName, content, extra) => {
          const options: SaveDialogOptions = {
            title: extra?.title ?? 'Exportar catálogo a Excel',
            defaultPath: join(app.getPath('documents'), safeFileName(suggestedName, '.xlsx', extra?.fallbackName ?? 'catalogo-productos')),
            filters: [{ name: 'Libro de Excel', extensions: ['xlsx'] }]
          }
          const picked = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
          if (picked.canceled || !picked.filePath) return null
          return writeExportFile(picked.filePath, content)
        },
        restartAfterRestore: () => {
          // Se espera a que la respuesta IPC llegue a la ventana antes de reiniciar.
          setTimeout(() => {
            database = null
            app.relaunch()
            app.exit(0)
          }, 300)
        }
      }
      registerIpc(
        ipcMain,
        { services, session, logger, printer, system },
        (event) => mainWindow !== null && event.sender.id === mainWindow.webContents.id
      )
      // Bloque 4A: imágenes de solo lectura confinadas a product-images; las no referenciadas se limpian.
      const imageStore = new ProductImageStore(productImagesDir)
      protocol.handle(MEDIA_SCHEME, createMediaHandler(imageStore))
      try {
        services.products.pruneOrphanImages()
      } catch (error) {
        logger.error('No se pudieron limpiar imágenes huérfanas', error)
      }
      hardenSessions(() => services.cloud.allowedOrigin())
      if (!isDev) Menu.setApplicationMenu(null)
      createWindow()
    }
  })
}

/** Seguridad de Electron (sección 2.3). */
function hardenSessions(cloudOrigin: () => string | null): void {
  const ses = electronSession.defaultSession
  // Sin cámara, micrófono, notificaciones, geolocalización, etc.
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  // Sin Internet: solo recursos locales. Bloque 4C: el único origen remoto es el HTTPS exacto del WebDAV
  // configurado y solo para el Main Process (network-policy.ts); la ventana nunca llega a él.
  ses.webRequest.onBeforeRequest((details, callback) => {
    let origin: string | null = null
    try {
      origin = cloudOrigin()
    } catch {
      origin = null
    }
    callback({ cancel: !isRequestAllowed(details, { isDev, cloudOrigin: origin }) })
  })
}

/** PKG-001: icono de la ventana y la barra de tareas (en el instalador va en resources/icon.ico). */
function windowIconPath(): string {
  return app.isPackaged ? join(process.resourcesPath, 'icon.ico') : join(app.getAppPath(), 'build', 'icon.ico')
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 800,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    title: 'POS Desktop',
    icon: windowIconPath(),
    autoHideMenuBar: true,
    backgroundColor: '#eef2f6',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      spellcheck: false,
      devTools: isDev
    }
  })

  mainWindow.once('ready-to-show', () => mainWindow?.show())
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // Navegación y ventanas nuevas bloqueadas.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    logger.info(`window.open bloqueado: ${url}`)
    return { action: 'deny' }
  })
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (url !== mainWindow?.webContents.getURL()) {
      event.preventDefault()
      logger.info(`Navegación bloqueada: ${url}`)
    }
  })
  mainWindow.webContents.on('will-attach-webview', (event) => event.preventDefault())

  if (isDev && process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// Ninguna ventana puede abrir enlaces externos ni crear webviews.
app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }))
  contents.on('will-attach-webview', (event) => event.preventDefault())
})

app.on('window-all-closed', () => {
  app.quit()
})

function closeDatabase(): void {
  database?.close()
  database = null
}

/**
 * RF-014: respaldo automático al cerrar. Se detiene el cierre, se respalda (con límite de tiempo para no
 * dejar la app colgada) y después se cierra la base y se vuelve a pedir la salida. Antes del asistente
 * inicial o tras una restauración no hay nada que respaldar.
 */
app.on('before-quit', (event?: { preventDefault(): void }) => {
  const services = appServices
  if (exitBackupDone || !services || !database || !services.backups.wantsExitBackup() || !event) {
    exitBackupDone = true
    closeDatabase()
    return
  }
  event.preventDefault()
  exitBackupDone = true
  const userId = appSession?.peek() ?? null
  // Bloque 4C: la subida a la nube (si está activa) comparte el mismo límite de tiempo y se cancela al agotarse.
  const upload = (backup: Parameters<typeof services.cloud.uploadOnExit>[0], signal: AbortSignal) => services.cloud.uploadOnExit(backup, userId, signal)
  void runExitBackup(services.backups, userId, EXIT_BACKUP_TIMEOUT_MS, logger, upload).then((outcome) => {
    if (outcome === 'timeout') {
      // BE-S3-002: sqlite.backup() sigue corriendo sobre esta conexión; cerrarla ahora la dejaría a medias.
      // Se termina el proceso sin cerrar: SQLite recupera el WAL al siguiente arranque y el `.partial`
      // sobrante se borra en el siguiente respaldo.
      logger.error('Cierre sin cerrar la base: el respaldo al salir no terminó a tiempo')
      app.exit(0)
      return
    }
    closeDatabase()
    app.quit()
  })
})
