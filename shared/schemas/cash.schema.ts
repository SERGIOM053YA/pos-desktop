import { z } from 'zod'
import { centsSchema, idSchema, optionalText, reasonSchema } from './common'

export const openRegisterSchema = z.object({
  openingAmount: centsSchema,
  notes: optionalText(500)
})

export const cashMovementSchema = z.object({
  type: z.enum(['in', 'out']),
  amount: centsSchema.refine((v) => v > 0, 'El importe debe ser mayor que cero'),
  reason: reasonSchema
})

export const closeRegisterSchema = z.object({
  countedCash: centsSchema,
  notes: optionalText(500)
})

export const registersQuerySchema = z.object({
  limit: z.number().int().min(1).max(200).default(30),
  offset: z.number().int().min(0).default(0)
})

export const registerIdSchema = z.object({ cashRegisterId: idSchema })

export type OpenRegisterInput = z.input<typeof openRegisterSchema>
export type CashMovementInput = z.input<typeof cashMovementSchema>
export type CloseRegisterInput = z.input<typeof closeRegisterSchema>
