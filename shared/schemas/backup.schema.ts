import { z } from 'zod'
import { idSchema } from './common'

/** Palabra que el Superadmin escribe para confirmar una restauración (RF-014). */
export const RESTORE_CONFIRMATION = 'RESTAURAR'

const filePathSchema = z.string().trim().min(3).max(1000)

/** Un respaldo del historial o un archivo externo (por ejemplo, una USB). */
export const backupSourceSchema = z
  .object({
    backupId: idSchema.nullish().transform((v) => v ?? null),
    filePath: filePathSchema.nullish().transform((v) => v ?? null)
  })
  .refine((v) => (v.backupId === null) !== (v.filePath === null), {
    message: 'Elige un respaldo del historial o un archivo',
    path: ['backupId']
  })

export const restoreBackupSchema = z
  .object({
    backupId: idSchema.nullish().transform((v) => v ?? null),
    filePath: filePathSchema.nullish().transform((v) => v ?? null),
    confirmation: z.string()
  })
  .refine((v) => (v.backupId === null) !== (v.filePath === null), {
    message: 'Elige un respaldo del historial o un archivo',
    path: ['backupId']
  })
  .refine((v) => v.confirmation.trim().toUpperCase() === RESTORE_CONFIRMATION, {
    message: `Escribe ${RESTORE_CONFIRMATION} para confirmar`,
    path: ['confirmation']
  })

export type BackupSourceInput = z.input<typeof backupSourceSchema>
export type RestoreBackupInput = z.input<typeof restoreBackupSchema>
