import { z } from 'zod'

/** Clave de licencia pegada por el usuario: `POS1.<payload>.<firma>` en base64url. */
export const activateLicenseSchema = z.object({
  token: z
    .string()
    .trim()
    .min(20, 'Pega la clave de licencia completa')
    .max(4096, 'La clave de licencia es demasiado larga')
})

export type ActivateLicenseInput = z.input<typeof activateLicenseSchema>
