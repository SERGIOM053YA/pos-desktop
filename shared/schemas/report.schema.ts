import { z } from 'zod'
import { dateOnlySchema, idSchema } from './common'

/** Máximo un año por consulta: los reportes se agregan en memoria. */
const MAX_RANGE_DAYS = 366

const rangeSchema = {
  /** Día inicial y final (inclusive), en la zona horaria del negocio. */
  from: dateOnlySchema,
  to: dateOnlySchema
}

const validRange = (v: { from: string; to: string }) => v.from <= v.to
const shortRange = (v: { from: string; to: string }) =>
  (Date.parse(`${v.to}T00:00:00Z`) - Date.parse(`${v.from}T00:00:00Z`)) / 86_400_000 < MAX_RANGE_DAYS

export const salesReportSchema = z
  .object({
    ...rangeSchema,
    /** Solo con reports.global; sin él se fuerza el usuario actual. */
    userId: idSchema.nullish().transform((v) => v ?? null),
    topProducts: z.number().int().min(1).max(500).default(20)
  })
  .refine(validRange, { message: 'La fecha inicial debe ser anterior o igual a la final', path: ['from'] })
  .refine(shortRange, { message: 'El periodo no puede superar un año', path: ['to'] })

export const auditQuerySchema = z
  .object({
    from: dateOnlySchema.nullish().transform((v) => v ?? null),
    to: dateOnlySchema.nullish().transform((v) => v ?? null),
    userId: idSchema.nullish().transform((v) => v ?? null),
    module: z.string().trim().max(40).nullish().transform((v) => v || null),
    /** Texto que contiene la acción, por ejemplo «cancel». */
    action: z.string().trim().max(60).nullish().transform((v) => v || null),
    entity: z.string().trim().max(40).nullish().transform((v) => v || null),
    entityId: idSchema.nullish().transform((v) => v ?? null),
    limit: z.number().int().min(1).max(1000).default(100),
    offset: z.number().int().min(0).default(0)
  })
  .refine((v) => v.from === null || v.to === null || v.from <= v.to, {
    message: 'La fecha inicial debe ser anterior o igual a la final',
    path: ['from']
  })

export const saveCsvSchema = z.object({
  /** Nombre sugerido sin ruta, por ejemplo ventas-2026-12.csv. */
  suggestedName: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^\\/:*?"<>|]+$/, 'Nombre de archivo inválido')
    // BE-S3-003: . y .. son nombres reservados (carpeta actual y superior).
    .refine((name) => name !== '.' && name !== '..', 'Nombre de archivo inválido'),
  content: z.string().max(50_000_000),
  /** Para la auditoría: qué se exportó. */
  report: z.string().trim().min(1).max(40)
})

export type SalesReportInput = z.input<typeof salesReportSchema>
export type AuditQueryInput = z.input<typeof auditQuerySchema>
export type SaveCsvInput = z.input<typeof saveCsvSchema>
