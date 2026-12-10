import { z } from 'zod'
import { centsSchema, dateOnlySchema, idSchema, optionalText, qtyBaseSchema, reasonSchema } from './common'

export const receiptItemSchema = z.object({
  productId: idSchema,
  /** Cantidad en unidad base entera (piezas, gramos o mililitros). */
  qty: qtyBaseSchema,
  /** Costo en centavos por unidad comercial (pieza, kg o litro). */
  unitCost: centsSchema,
  lotNumber: optionalText(60),
  expiresAt: dateOnlySchema.nullish().transform((v) => v ?? null)
})

export const stockReceiptSchema = z.object({
  supplierName: optionalText(120),
  notes: optionalText(500),
  items: z.array(receiptItemSchema).min(1, 'Agrega al menos un producto').max(500)
})

export const adjustmentSchema = z.object({
  batchId: idSchema,
  type: z.enum(['adjust_in', 'adjust_out', 'waste']),
  qty: qtyBaseSchema,
  reason: reasonSchema
})

export const batchesQuerySchema = z.object({
  productId: idSchema,
  includeClosed: z.boolean().default(false)
})

export const movementsQuerySchema = z.object({
  productId: idSchema.nullish(),
  limit: z.number().int().min(1).max(500).default(100),
  offset: z.number().int().min(0).default(0)
})

export type StockReceiptInput = z.input<typeof stockReceiptSchema>
export type StockReceiptParsed = z.output<typeof stockReceiptSchema>
export type AdjustmentInput = z.infer<typeof adjustmentSchema>
