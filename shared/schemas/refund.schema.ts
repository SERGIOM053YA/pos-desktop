import { z } from 'zod'
import { authorizationSchema } from './auth.schema'
import { idSchema, qtyBaseSchema, reasonSchema } from './common'

const authorization = authorizationSchema.nullish().transform((v) => v ?? null)

/** Cancelación de una venta completa en la misma sesión de caja (RF-015, RN-026). */
export const cancelSaleSchema = z.object({
  saleId: idSchema,
  reason: reasonSchema,
  authorization
})

export const refundLineSchema = z.object({
  saleDetailId: idSchema,
  /** Cantidad a devolver en unidad base entera (piezas, gramos o mililitros). */
  qty: qtyBaseSchema,
  /** true = regresa al lote de origen; false = merma (no está en condiciones). */
  restock: z.boolean()
})

/** Devolución total o parcial, en cualquier sesión de caja abierta (RF-015). */
export const refundSaleSchema = z
  .object({
    saleId: idSchema,
    lines: z.array(refundLineSchema).min(1, 'Elige al menos un producto a devolver').max(500),
    method: z.enum(['cash', 'transfer']),
    reason: reasonSchema,
    authorization
  })
  .refine((v) => new Set(v.lines.map((l) => l.saleDetailId)).size === v.lines.length, {
    message: 'Un producto aparece dos veces en la devolución',
    path: ['lines']
  })

export const saleFolioSchema = z.object({
  folio: z.string().trim().min(1, 'Escribe el folio').max(20)
})

export type CancelSaleInput = z.input<typeof cancelSaleSchema>
export type RefundSaleInput = z.input<typeof refundSaleSchema>
export type RefundLineInput = z.input<typeof refundLineSchema>
