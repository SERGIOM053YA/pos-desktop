// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { PermissionKey } from '@shared/permissions'
import { DEFAULT_SETTINGS } from '@shared/settings'
import type { BackupDto, CloudBackupStatus, LicenseStatus } from '@shared/types'
import { SessionProvider } from '@/app/session'
import { Shell } from '@/app/Shell'
import { licenseBanner } from '@/lib/license'
import { BackupsPage, cloudBadge } from '@/pages/backups/BackupsPage'
import { LicensePage } from '@/pages/license/LicensePage'
import { SettingsPage } from '@/pages/settings/SettingsPage'
import { installFakeApi, SESSION } from './fake-api'

/** Bloque 4C: activación de licencia, aviso de solo lectura en el Shell y configuración WebDAV. */

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const MACHINE = 'ABCD-EFGH-JKMN-PQRS-TVWX'

const license = (over: Partial<LicenseStatus> = {}): LicenseStatus => ({
  type: 'trial',
  state: 'active',
  writable: true,
  machineId: MACHINE,
  customer: null,
  licenseId: null,
  issuedAt: null,
  expiresAt: '2027-01-08T18:00:00.000Z',
  graceEndsAt: null,
  daysLeft: 23,
  warning: false,
  message: 'Prueba de 30 días: 23 día(s) restantes.',
  ...over
})

const READ_ONLY = license({ state: 'read_only', writable: false, daysLeft: 0, warning: true, message: 'La prueba de 30 días terminó. El sistema está en modo solo lectura.' })

const OWNER: PermissionKey[] = [...SESSION.permissions, 'settings.manage', 'backups.create', 'backups.restore']

function renderWith(node: React.ReactNode, permissions: PermissionKey[] = OWNER) {
  return render(<SessionProvider initial={{ ...SESSION, permissions }}>{node}</SessionProvider>)
}

describe('licenseBanner', () => {
  it('avisa con ≤ 7 días, en gracia, en solo lectura y con reloj alterado; nada si falta mucho', () => {
    expect(licenseBanner(null)).toBeNull()
    expect(licenseBanner(license())).toBeNull()
    expect(licenseBanner(license({ type: 'owner_permanent', daysLeft: null, expiresAt: null }))).toBeNull()
    expect(licenseBanner(license({ daysLeft: 7 }))).toMatchObject({ tone: 'warning', text: expect.stringContaining('vence en 7'), action: 'Activar licencia' })
    expect(licenseBanner(license({ type: 'monthly', daysLeft: 0 }))).toMatchObject({ text: expect.stringContaining('vence hoy'), action: 'Renovar licencia' })
    expect(licenseBanner(license({ type: 'annual', state: 'grace', daysLeft: 3 }))).toMatchObject({ tone: 'warning', text: expect.stringContaining('3 día(s) de gracia') })
    expect(licenseBanner(license({ type: 'annual', state: 'grace', daysLeft: null }))).toMatchObject({ text: expect.stringContaining('0 día(s)') })
    expect(licenseBanner(READ_ONLY)).toMatchObject({ tone: 'danger', text: expect.stringContaining('Modo solo lectura') })
    expect(licenseBanner(license({ state: 'clock_tampered', writable: false }))).toMatchObject({ tone: 'danger', text: expect.stringContaining('Reloj alterado') })
  })
})

describe('Shell: aviso de licencia', () => {
  it('en solo lectura muestra el aviso y lleva directo a activar la licencia; tras activar desaparece', async () => {
    let current = READ_ONLY
    const { calls } = installFakeApi({
      'license.status': () => current,
      'license.activate': () => {
        current = license({ type: 'monthly', daysLeft: 30, customer: 'Tienda Centro', message: 'Mensual: 30 día(s) restantes.' })
        return current
      }
    })
    renderWith(<Shell />)
    const banner = await screen.findByTestId('license-banner')
    expect(banner.getAttribute('role')).toBe('alert')
    expect(banner.textContent).toContain('Modo solo lectura')
    fireEvent.click(within(banner).getByRole('button', { name: 'Activar licencia' }))
    expect(await screen.findByRole('heading', { name: 'Licencia' })).toBeTruthy()
    expect(within(screen.getByTestId('license-banner')).queryByRole('button')).toBeNull()
    expect((await screen.findByTestId('license-plan')).textContent).toBe('Prueba 30 días')
    expect(screen.getByTestId('license-state').textContent).toBe('Solo lectura')
    expect((screen.getByLabelText('Huella del equipo') as HTMLInputElement).value).toBe(MACHINE)

    fireEvent.change(screen.getByLabelText('Clave de licencia'), { target: { value: '  POS1.payload-de-prueba.firma-de-prueba  ' } })
    fireEvent.click(screen.getByRole('button', { name: /Activar/ }))
    await waitFor(() => expect(screen.getByTestId('license-plan').textContent).toBe('Mensual'))
    expect(calls.find((c) => c.path === 'license.activate')?.input).toEqual({ token: 'POS1.payload-de-prueba.firma-de-prueba' })
    await waitFor(() => expect(screen.queryByTestId('license-banner')).toBeNull())
  })

  it('un vendedor ve el aviso pero no el acceso a Licencia (no puede activar)', async () => {
    installFakeApi({ 'license.status': () => license({ state: 'grace', type: 'monthly', daysLeft: 2, warning: true }) })
    renderWith(<Shell />, ['sales.create'])
    const banner = await screen.findByTestId('license-banner')
    expect(banner.getAttribute('data-tone')).toBe('warning')
    expect(within(banner).queryByRole('button')).toBeNull()
  })

  it('un rechazo LICENSE_READ_ONLY de Main actualiza el aviso al momento', async () => {
    let current = license()
    installFakeApi({ 'license.status': () => current })
    renderWith(<Shell />)
    await screen.findByPlaceholderText('Escanea o busca un producto (F2)')
    expect(screen.queryByTestId('license-banner')).toBeNull()
    current = READ_ONLY
    const { call } = await import('@/lib/api')
    await expect(call(Promise.resolve({ ok: false as const, code: 'LICENSE_READ_ONLY' as const, message: 'Solo lectura' }))).rejects.toThrow('Solo lectura')
    expect(await screen.findByTestId('license-banner')).toBeTruthy()
  })
})

describe('LicensePage', () => {
  it('copia la huella y muestra el error de una clave rechazada', async () => {
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    installFakeApi({
      'license.status': () => license(),
      'license.activate': () => {
        throw new Error('La firma de la licencia no es válida')
      }
    })
    renderWith(<LicensePage navigate={() => {}} />)
    fireEvent.click(await screen.findByRole('button', { name: /Copiar/ }))
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(MACHINE))
    expect((await screen.findByRole('status')).textContent).toContain('copiada')
    fireEvent.change(screen.getByLabelText('Clave de licencia'), { target: { value: 'POS1.alterada.alterada-xxxxxxxx' } })
    fireEvent.click(screen.getByRole('button', { name: /Activar/ }))
    expect(await screen.findByText('La firma de la licencia no es válida')).toBeTruthy()
  })

  it('sin portapapeles usa la copia clásica; sin permiso de Configuración no se puede activar', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })
    const exec = vi.fn(() => true)
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true })
    installFakeApi({ 'license.status': () => license({ type: 'owner_permanent', daysLeft: null, expiresAt: null, customer: 'Dueño' }) })
    renderWith(<LicensePage navigate={() => {}} />, ['sales.create'])
    expect((await screen.findByTestId('license-days')).textContent).toBe('Sin vencimiento')
    fireEvent.click(screen.getByRole('button', { name: /Copiar/ }))
    await waitFor(() => expect(exec).toHaveBeenCalledWith('copy'))
    expect(screen.getByText(/Solo un usuario con permiso de Configuración/)).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Clave de licencia'), { target: { value: 'POS1.xxxxxxxxxxxxxxxx.yyyyyyyy' } })
    expect((screen.getByRole('button', { name: /Activar/ }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('SettingsPage: sección Licencia', () => {
  it('muestra plan, estado y huella, con acceso a la pantalla de Licencia', async () => {
    const navigate = vi.fn()
    installFakeApi({ 'license.status': () => license({ type: 'annual', daysLeft: 200 }), 'settings.get': () => DEFAULT_SETTINGS, 'tickets.printers': () => [] })
    renderWith(<SettingsPage navigate={navigate} />)
    const card = await screen.findByTestId('settings-license')
    expect(card.textContent).toContain('Anual')
    expect(card.textContent).toContain('Activa')
    expect(card.textContent).toContain(MACHINE)
    fireEvent.click(within(card).getByRole('button', { name: 'Ver o activar licencia' }))
    expect(navigate).toHaveBeenCalledWith('license')
  })
})

const CLOUD_EMPTY: CloudBackupStatus = {
  secureStorageAvailable: true,
  configured: false,
  url: null,
  username: null,
  hasPassword: false,
  hasPassphrase: false,
  autoUpload: false,
  remoteRetention: 30,
  allowPrivateNetwork: false,
  uploading: false,
  lastUpload: null
}

const BACKUP: BackupDto = {
  id: 1,
  fileName: 'pos-respaldo-20261210-150000-manual.sqlite',
  filePath: 'D:\\Respaldos\\pos-respaldo-20261210-150000-manual.sqlite',
  trigger: 'manual',
  sizeBytes: 1000,
  sha256: 'ab'.repeat(32),
  schemaVersion: '1',
  integrityOk: true,
  userName: 'Dueño',
  createdAt: '2026-12-10T15:00:00.000Z',
  exists: true
}

describe('BackupsPage: respaldo en la nube (WebDAV)', () => {
  it('configura URL, usuario, contraseña de aplicación y frase, prueba la conexión y sube', async () => {
    let cloud = CLOUD_EMPTY
    const { calls } = installFakeApi({
      'backups.status': () => ({ directory: 'D:\\Respaldos', retention: 30, lastBackup: null }),
      'backups.list': () => [BACKUP, { ...BACKUP, id: 2, cloudStatus: 'uploaded', cloudUploadedAt: '2026-12-10T15:01:00.000Z' }, { ...BACKUP, id: 3, trigger: 'cash_close', cloudStatus: 'error', cloudError: 'cuota' }],
      'cloud.status': () => cloud,
      'cloud.configure': (input) => {
        cloud = { ...CLOUD_EMPTY, configured: true, url: (input as { url: string }).url, username: 'tienda', hasPassword: true, hasPassphrase: true, autoUpload: true }
        return cloud
      },
      'cloud.test': () => ({ ok: true, remoteFolder: '/dav/POS-Desktop/X/', message: 'Conexión correcta' }),
      'cloud.upload': () => ({ backup: BACKUP, remotePath: '/x', encryptedBytes: 10, pruned: [] }),
      'cloud.listRemote': () => [{ name: 'pos-respaldo-20261210-150000-manual.sqlite.gz.enc', sizeBytes: 10, modifiedAt: null }],
      'cloud.download': () => ({ filePath: 'D:\\Respaldos\\nube\\x.sqlite', fileName: 'x.sqlite' }),
      'backups.inspect': () => ({
        filePath: 'D:\\Respaldos\\nube\\x.sqlite',
        fileName: 'x.sqlite',
        sizeBytes: 1,
        sha256: 'cd'.repeat(32),
        schemaVersion: '1',
        currentSchemaVersion: '1',
        integrityOk: true,
        integrity: ['ok'],
        isPosDatabase: true,
        hashMatches: null,
        salesCount: 1,
        lastSaleAt: null,
        restorable: true,
        problems: []
      })
    })
    renderWith(<BackupsPage navigate={() => {}} />)
    const panel = await screen.findByTestId('cloud-panel')
    expect(within(panel).getByTestId('cloud-state').textContent).toBe('Sin configurar')
    // Indicador del historial: Local / En la nube / Error.
    await waitFor(() => expect(screen.getAllByTestId('cloud-badge').map((b) => b.textContent)).toEqual(['Local', 'En la nube', 'Error']))
    expect(screen.getByText('Al cerrar caja')).toBeTruthy()

    fireEvent.change(within(panel).getByLabelText('URL WebDAV'), { target: { value: 'https://nube.ejemplo.mx/remote.php/dav/files/tienda/' } })
    fireEvent.change(within(panel).getByLabelText('Usuario WebDAV'), { target: { value: 'tienda' } })
    fireEvent.change(within(panel).getByLabelText('Contraseña de aplicación'), { target: { value: 'app-pass' } })
    fireEvent.change(within(panel).getByLabelText('Frase de cifrado'), { target: { value: 'frase secreta larga' } })
    fireEvent.click(within(panel).getByLabelText('Subida automática'))
    fireEvent.change(within(panel).getByLabelText('Respaldos a conservar en la nube'), { target: { value: '15' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Guardar' }))
    expect(await within(panel).findByText(/guardada/)).toBeTruthy()
    expect(calls.find((c) => c.path === 'cloud.configure')?.input).toEqual({
      url: 'https://nube.ejemplo.mx/remote.php/dav/files/tienda/',
      username: 'tienda',
      password: 'app-pass',
      passphrase: 'frase secreta larga',
      autoUpload: true,
      remoteRetention: 15,
      allowPrivateNetwork: false
    })
    // Los secretos no vuelven a la interfaz: los campos quedan vacíos con «guardada».
    await waitFor(() => expect((within(panel).getByLabelText('Contraseña de aplicación') as HTMLInputElement).value).toBe(''))
    expect(within(panel).getAllByText(/^Guardada\. Déjala vacía para conservarla/)).toHaveLength(2)

    fireEvent.click(within(panel).getByRole('button', { name: /Probar conexión/ }))
    expect(await within(panel).findByText('Conexión correcta')).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: /Subir respaldo ahora/ }))
    expect(await within(panel).findByText(/Respaldo subido y cifrado/)).toBeTruthy()

    fireEvent.click(within(panel).getByRole('button', { name: /Ver respaldos en la nube/ }))
    fireEvent.click(await within(panel).findByRole('button', { name: /Descargar y verificar/ }))
    expect(await screen.findByText('Restaurar respaldo')).toBeTruthy()
    expect(calls.find((c) => c.path === 'backups.inspect')?.input).toEqual({ filePath: 'D:\\Respaldos\\nube\\x.sqlite' })
  })

  it('muestra errores del Main (p. ej. 507) y sin almacén seguro avisa; quitar la configuración', async () => {
    let cloud: CloudBackupStatus = { ...CLOUD_EMPTY, configured: true, url: 'https://n.mx/dav/', username: 'u', hasPassword: true, hasPassphrase: true, lastUpload: { at: '2026-12-10T15:00:00.000Z', ok: false, message: 'cuota' } }
    installFakeApi({
      'backups.status': () => ({ directory: 'D:\\R', retention: 30, lastBackup: null }),
      'backups.list': () => [],
      'cloud.status': () => cloud,
      'cloud.upload': () => {
        throw new Error('El espacio en la nube está lleno (507)')
      },
      'cloud.clear': () => {
        cloud = { ...CLOUD_EMPTY, secureStorageAvailable: false }
        return cloud
      }
    })
    renderWith(<BackupsPage navigate={() => {}} />)
    const panel = await screen.findByTestId('cloud-panel')
    expect(within(panel).getByTestId('cloud-state').textContent).toBe('Con error')
    fireEvent.click(within(panel).getByRole('button', { name: /Subir respaldo ahora/ }))
    expect(await within(panel).findByText('El espacio en la nube está lleno (507)')).toBeTruthy()
    fireEvent.click(within(panel).getByRole('button', { name: /Quitar/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Quitar configuración' }))
    expect(await within(panel).findByText(/no ofrece almacén seguro/)).toBeTruthy()
  })

  it('UX-4C-001: «Quitar» pide confirmación; cancelar conserva la configuración y confirmar llama a cloud.clear', async () => {
    let cloud: CloudBackupStatus = { ...CLOUD_EMPTY, configured: true, url: 'https://n.mx/dav/', username: 'u', hasPassword: true, hasPassphrase: true }
    const { calls } = installFakeApi({
      'backups.status': () => ({ directory: 'D:\\R', retention: 30, lastBackup: null }),
      'backups.list': () => [],
      'cloud.status': () => cloud,
      'cloud.clear': () => {
        cloud = { ...CLOUD_EMPTY }
        return cloud
      }
    })
    renderWith(<BackupsPage navigate={() => {}} />)
    const panel = await screen.findByTestId('cloud-panel')
    const cleared = () => calls.filter((c) => c.path === 'cloud.clear').length

    fireEvent.click(within(panel).getByRole('button', { name: /Quitar/ }))
    const dialog = await screen.findByRole('dialog', { name: '¿Quitar la configuración de la nube?' })
    expect(within(dialog).getByText(/no se eliminan/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(cleared()).toBe(0)
    expect(within(panel).getByRole('button', { name: /Quitar/ })).toBeTruthy()
    expect((within(panel).getByLabelText('Usuario WebDAV') as HTMLInputElement).value).toBe('u')

    fireEvent.click(within(panel).getByRole('button', { name: /Quitar/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Quitar configuración' }))
    expect(await within(panel).findByText('Configuración de la nube eliminada de este equipo')).toBeTruthy()
    expect(cleared()).toBe(1)
    expect(within(panel).queryByRole('button', { name: /^Quitar$/ })).toBeNull()
  })

  it('cloudBadge cubre los cuatro estados', () => {
    expect(cloudBadge(BACKUP)).toMatchObject({ label: 'Local' })
    expect(cloudBadge({ ...BACKUP, cloudStatus: 'pending' })).toMatchObject({ label: 'Subiendo…' })
    expect(cloudBadge({ ...BACKUP, cloudStatus: 'uploaded', cloudUploadedAt: null })).toMatchObject({ label: 'En la nube', title: undefined })
    expect(cloudBadge({ ...BACKUP, cloudStatus: 'error', cloudError: null })).toMatchObject({ label: 'Error' })
  })
})
