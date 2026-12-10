import { z } from 'zod'
import { authorizationSchema } from './auth.schema'
import { centsSchema, idSchema, optionalText, qtyBaseSchema, reasonSchema } from './common'

export const discountSpecSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('amount'), value: centsSchema }),
  z.object({
    kind: z.literal('percent'),
    /** Puntos base: 100 = 1 %, 10000 = 100 %. */
    value: z.number().int().min(0).max(10000)
  })
])

export const cartLineSchema = z.object({
  productId: idSchema,
  /** Cantidad en unidad base entera (piezas, gramos o mililitros). */
  qty: qtyBaseSchema,
  priceType: z.enum(['retail', 'wholesale']).default('retail'),
  discount: discountSpecSchema.nullish().transform((v) => v ?? null)
})

export const transferInputSchema = z.object({
  amount: centsSchema.refine((v) => v > 0, 'El importe debe ser mayor que cero'),
  reference: z.string().trim().min(1, 'Escribe la referencia bancaria').max(60),
  /** Fecha y hora de la transferencia; si falta, se usa la hora del registro. */
  transferAt: z.iso.datetime({ offset: true }).nullish().transform((v) => v ?? null),
  /** Quien tiene payments.verify puede confirmarla en el momento. */
  confirmNow: z.boolean().default(false)
})

export const paymentsInputSchema = z.object({
  /** Efectivo entregado por el cliente; null si no paga en efectivo. */
  cashReceived: centsSchema.nullish().transform((v) => v ?? null),
  transfers: z.array(transferInputSchema).max(5, 'Máximo 5 transferencias por venta').default([])
})

const cartSchema = {
  heldSaleId: idSchema.nullish().transform((v) => v ?? null),
  lines: z.array(cartLineSchema).min(1, 'El carrito está vacío').max(500, 'Máximo 500 líneas por venta'),
  saleDiscount: discountSpecSchema.nullish().transform((v) => v ?? null)
}

export const holdSaleSchema = z.object(cartSchema)

export const completeSaleSchema = z.object({
  ...cartSchema,
  payments: paymentsInputSchema,
  authorization: authorizationSchema.nullish().transform((v) => v ?? null)
})

export const collectBalanceSchema = z.object({
  saleId: idSchema,
  payments: paymentsInputSchema
})

export const verifyTransferSchema = z
  .object({
    paymentId: idSchema,
    decision: z.enum(['confirm', 'reject']),
    reason: optionalText(500)
  })
  .refine((v) => v.decision === 'confirm' || (v.reason !== null && v.reason.length >= 3), {
    message: 'Escribe el motivo del rechazo',
    path: ['reason']
  })

export const salesQuerySchema = z.object({
  /** null = sesión de caja abierta. */
  cashRegisterId: idSchema.nullish().transform((v) => v ?? null),
  limit: z.number().int().min(1).max(500).default(200),
  offset: z.number().int().min(0).default(0)
})

export const saleIdSchema = z.object({ saleId: idSchema })

export const discardHeldSchema = z.object({ saleId: idSchema, reason: reasonSchema.optional() })

export type DiscountSpecInput = z.infer<typeof discountSpecSchema>
export type CartLineInput = z.input<typeof cartLineSchema>
export type HoldSaleInput = z.input<typeof holdSaleSchema>
export type CompleteSaleInput = z.input<typeof completeSaleSchema>
export type CompleteSaleParsed = z.output<typeof completeSaleSchema>
export type PaymentsInput = z.input<typeof paymentsInputSchema>
export type PaymentsParsed = z.output<typeof paymentsInputSchema>
export type CollectBalanceInput = z.input<typeof collectBalanceSchema>
export type VerifyTransferInput = z.input<typeof verifyTransferSchema>
export type AuthorizationInput = z.infer<typeof authorizationSchema>
