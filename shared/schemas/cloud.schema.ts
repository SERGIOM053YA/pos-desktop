import { z } from 'zod'

/** Frase de cifrado mínima: protege los respaldos aunque alguien obtenga la cuenta de la nube. */
export const CLOUD_PASSPHRASE_MIN = 12

/** Nombre de un respaldo cifrado en la nube. Estricto: nunca rutas ni `..`. */
export const CLOUD_FILE_PATTERN = /^pos-respaldo-\d{8}-\d{6}-(manual|on_exit|pre_restore|cash_close)(-\d{1,4})?\.sqlite\.gz\.enc$/

/**
 * Configuración WebDAV. La contraseña de aplicación y la frase de cifrado son opcionales al editar:
 * vacías conservan las guardadas. La URL se valida a fondo en Main (origen HTTPS, sin credenciales).
 */
export const cloudConfigSchema = z.object({
  url: z.string().trim().min(8, 'Escribe la URL WebDAV completa').max(500),
  username: z.string().trim().min(1, 'Escribe el usuario').max(200),
  password: z.string().max(500).optional().transform((v) => (v && v.length > 0 ? v : null)),
  passphrase: z
    .string()
    .max(500)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : null))
    .refine((v) => v === null || v.length >= CLOUD_PASSPHRASE_MIN, {
      message: `La frase de cifrado debe tener al menos ${CLOUD_PASSPHRASE_MIN} caracteres`
    }),
  autoUpload: z.boolean().default(false),
  remoteRetention: z.number().int().min(0).max(365).default(30),
  allowPrivateNetwork: z.boolean().default(false)
})

export const cloudUploadSchema = z
  .object({ backupId: z.number().int().positive().nullish().transform((v) => v ?? null) })
  .nullish()
  .transform((v) => v ?? { backupId: null })

export const cloudDownloadSchema = z.object({
  name: z.string().max(120).regex(CLOUD_FILE_PATTERN, 'Nombre de respaldo en la nube no válido')
})

export type CloudConfigInput = z.input<typeof cloudConfigSchema>
export type CloudUploadInput = z.input<typeof cloudUploadSchema>
export type CloudDownloadInput = z.input<typeof cloudDownloadSchema>
