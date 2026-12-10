import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, Menu, session as electronSession } from 'electron'
import { openDatabase, runMigrations, schemaVersion, type DatabaseHandle } from './database/connection'
import { seedDatabase } from './database/seed'
import { bootstrap } from './bootstrap'
import { registerIpc } from './ipc'
import { createFileLogger } from './lib/logger'
import { createTicketPrinter } from './printing/ticket-printer'
import { systemClock } from './lib/time'
import { createServices } from './services'
import { createArgon2Hasher } from './services/password'
import { SessionManager } from './session'

const isDev = !app.isPackaged && Boolean(process.env.ELECTRON_RENDERER_URL)
const logger = createFileLogger(join(app.getPath('userData'), 'logs'))

let mainWindow: BrowserWindow | null = null
let database: DatabaseHandle | null = null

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
      const services = createServices(handle, systemClock, createArgon2Hasher())
      const session = new SessionManager(systemClock, () => services.settings.get('auth.idle_timeout_minutes'))
      const printer = createTicketPrinter(() => mainWindow?.webContents ?? null)
      registerIpc(ipcMain, { services, session, logger, printer }, (event) => mainWindow !== null && event.sender.id === mainWindow.webContents.id)
      hardenSessions()
      if (!isDev) Menu.setApplicationMenu(null)
      createWindow()
    }
  })
}

/** Seguridad de Electron (sección 2.3). */
function hardenSessions(): void {
  const ses = electronSession.defaultSession
  // Sin cámara, micrófono, notificaciones, geolocalización, etc.
  ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  ses.setPermissionCheckHandler(() => false)
  // Sin Internet: se bloquea cualquier petición que no sea local.
  ses.webRequest.onBeforeRequest((details, callback) => {
    const url = details.url
    const allowed =
      url.startsWith('file://') ||
      url.startsWith('devtools://') ||
      url.startsWith('data:') ||
      url.startsWith('blob:') ||
      (isDev && (url.startsWith('http://localhost') || url.startsWith('ws://localhost') || url.startsWith('http://127.0.0.1') || url.startsWith('ws://127.0.0.1')))
    callback({ cancel: !allowed })
  })
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 800,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    title: 'POS Desktop',
    autoHideMenuBar: true,
    backgroundColor: '#f8fafc',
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

app.on('before-quit', () => {
  // El respaldo automático al cerrar (RF-014) se agrega en el sprint de respaldos.
  database?.close()
  database = null
})
