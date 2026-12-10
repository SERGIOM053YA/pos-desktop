// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { PermissionKey } from '@shared/permissions'
import type { BackupDto, BackupInspection } from '@shared/types'
import { SessionProvider } from '@/app/session'
import { BackupsPage, formatBytes } from '@/pages/backups/BackupsPage'
import { installFakeApi, SESSION } from './fake-api'

afterEach(() => cleanup())

const BACKUP: BackupDto = {
  id: 3,
  fileName: 'pos-respaldo-20261210-150000-manual.sqlite',
  filePath: 'D:\\Respaldos\\pos-respaldo-20261210-150000-manual.sqlite',
  trigger: 'manual',
  sizeBytes: 2_621_440,
  sha256: 'ab'.repeat(32),
  schemaVersion: '1765000000000',
  integrityOk: true,
  userName: 'Dueño',
  createdAt: '2026-12-10T15:00:00.000Z',
  exists: true
}

const INSPECTION: BackupInspection = {
  filePath: BACKUP.filePath,
  fileName: BACKUP.fileName,
  sizeBytes: BACKUP.sizeBytes,
  sha256: BACKUP.sha256,
  schemaVersion: BACKUP.schemaVersion,
  currentSchemaVersion: BACKUP.schemaVersion,
  integrityOk: true,
  integrity: ['ok'],
  isPosDatabase: true,
  hashMatches: true,
  salesCount: 42,
  lastSaleAt: '2026-12-10T14:59:00.000Z',
  restorable: true,
  problems: []
}

function renderPage(permissions: PermissionKey[]) {
  return render(
    <SessionProvider initial={{ ...SESSION, permissions }}>
      <BackupsPage navigate={() => {}} />
    </SessionProvider>
  )
}

describe('formatBytes', () => {
  it('B, KB y MB', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(2_621_440)).toBe('2.5 MB')
  })
})

describe('BackupsPage', () => {
  it('respalda ahora y muestra el historial', async () => {
    const { calls } = installFakeApi({
      'backups.status': () => ({ directory: 'D:\\Respaldos', retention: 30, lastBackup: BACKUP }),
      'backups.list': () => [BACKUP, { ...BACKUP, id: 2, trigger: 'on_exit', exists: false, fileName: 'viejo.sqlite', userName: null }],
      'backups.create': () => BACKUP
    })
    renderPage(['backups.create'])
    expect(await screen.findByText('D:\\Respaldos')).toBeTruthy()
    expect(screen.getByText('Eliminado por la retención')).toBeTruthy()
    expect(screen.getByText('Sistema')).toBeTruthy()
    // Sin backups.restore no aparecen las opciones de restauración.
    expect(screen.queryByRole('button', { name: /Restaurar/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Respaldar ahora/ }))
    expect(await screen.findByText(/Respaldo creado: .*2\.5 MB/)).toBeTruthy()
    expect(calls.filter((c) => c.path === 'backups.create')).toHaveLength(1)
  })

  it('restaurar exige escribir RESTAURAR y avisa que se reinicia', async () => {
    const { calls } = installFakeApi({
      'backups.status': () => ({ directory: 'D:\\Respaldos', retention: 30, lastBackup: BACKUP }),
      'backups.list': () => [BACKUP],
      'backups.inspect': () => INSPECTION,
      'backups.restore': () => ({ restartRequired: true })
    })
    renderPage(['backups.create', 'backups.restore'])
    fireEvent.click(await screen.findByRole('button', { name: /^Restaurar$/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('42')).toBeTruthy()
    const go = within(dialog).getByRole('button', { name: 'Restaurar y reiniciar' }) as HTMLButtonElement
    expect(go.disabled).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('Escribe RESTAURAR para confirmar'), { target: { value: 'restaurar' } })
    expect(go.disabled).toBe(false)
    fireEvent.click(go)
    expect(await within(dialog).findByText(/se está reiniciando/)).toBeTruthy()
    expect(calls.find((c) => c.path === 'backups.restore')?.input).toEqual({ backupId: 3, confirmation: 'restaurar' })
  })

  it('verificar muestra los problemas y no ofrece restaurar un archivo dañado', async () => {
    installFakeApi({
      'backups.status': () => ({ directory: 'D:\\Respaldos', retention: 30, lastBackup: null }),
      'backups.list': () => [BACKUP],
      'backups.pickFile': () => 'E:\\copia.sqlite',
      'backups.inspect': () => ({ ...INSPECTION, restorable: false, hashMatches: null, problems: ['El archivo no es una base de datos de POS Desktop'] })
    })
    renderPage(['backups.restore'])
    fireEvent.click(await screen.findByRole('button', { name: /Restaurar desde archivo/ }))
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('El archivo no es una base de datos de POS Desktop')).toBeTruthy()
    expect(within(dialog).queryByLabelText(/Escribe RESTAURAR/)).toBeNull()
    expect((within(dialog).getByRole('button', { name: 'Restaurar y reiniciar' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancelar' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })
})
