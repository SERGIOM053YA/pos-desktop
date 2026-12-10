import { z } from 'zod'

export const idSchema = z.number().int().positive()
export const centsSchema = z.number().int().min(0).max(1_000_000_000)
export const qtyBaseSchema = z.number().int().positive().max(1_000_000_000)

/** Fecha de calendario YYYY-MM-DD válida. */
export const dateOnlySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Usa el formato AAAA-MM-DD')
  .refine((value) => {
    const [y, m, d] = value.split('-').map(Number) as [number, number, number]
    const date = new Date(Date.UTC(y, m - 1, d))
    return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
  }, 'Fecha inválida')

export const reasonSchema = z.string().trim().min(3, 'Escribe un motivo de al menos 3 caracteres').max(500)

export const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullish()
    .transform((v) => (v ? v : null))

export const pagingSchema = z.object({
  limit: z.number().int().min(1).max(500).default(100),
  offset: z.number().int().min(0).default(0)
})

export const emptySchema = z.undefined().or(z.null()).or(z.object({}).strict())
