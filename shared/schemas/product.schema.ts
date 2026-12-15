import { z } from 'zod'
import { isProductImageFileName } from '../product-image'
import { centsSchema, idSchema, optionalText } from './common'

export const barcodeTypeSchema = z.enum(['EAN13', 'UPCA', 'CODE128', 'INTERNAL'])

export const categoryCreateSchema = z.object({ name: z.string().trim().min(2).max(60) })
export const categoryUpdateSchema = z.object({
  categoryId: idSchema,
  name: z.string().trim().min(2).max(60).optional(),
  active: z.boolean().optional()
})

const productFields = {
  name: z.string().trim().min(2, 'El nombre debe tener al menos 2 caracteres').max(120),
  description: optionalText(1000),
  categoryId: idSchema.nullish().transform((v) => v ?? null),
  salePrice: centsSchema,
  wholesalePrice: centsSchema.nullish().transform((v) => v ?? null),
  purchasePriceRef: centsSchema.default(0),
  minStock: z.number().int().min(0).max(1_000_000_000).default(0),
  isPerishable: z.boolean().default(false)
}

export const productCreateSchema = z.object({
  ...productFields,
  /** Vacío: el sistema genera P-000001, P-000002… */
  internalCode: z
    .string()
    .trim()
    .max(40)
    .regex(/^[A-Za-z0-9._-]*$/, 'Código interno: solo letras, números, punto y guiones')
    .nullish()
    .transform((v) => (v ? v.toUpperCase() : null)),
  unitId: idSchema,
  barcodes: z
    .array(z.object({ code: z.string().trim().min(1).max(48), type: barcodeTypeSchema }))
    .max(20)
    .default([]),
  generateInternalBarcode: z.boolean().default(false),
  /**
   * Bloque 4A: imagen elegida antes de registrar (products:pickImage sin productId). Solo se acepta un
   * nombre `<uuid>.<ext>` que este mismo usuario preparó en esta sesión; nunca una ruta.
   */
  imageFileName: z
    .string()
    .refine(isProductImageFileName, 'Imagen inválida')
    .nullish()
    .transform((v) => v ?? null)
})

/** Bloque 4A: elegir imagen para un producto existente o, sin productId, para el alta en curso. */
export const productImagePickSchema = z.object({ productId: idSchema.nullish().transform((v) => v ?? null) }).nullish()
export const productImageDiscardSchema = z.object({ fileName: z.string().refine(isProductImageFileName, 'Imagen inválida') })

export const productUpdateSchema = z.object({
  productId: idSchema,
  name: productFields.name.optional(),
  description: optionalText(1000).optional(),
  categoryId: idSchema.nullable().optional(),
  unitId: idSchema.optional(),
  salePrice: centsSchema.optional(),
  wholesalePrice: centsSchema.nullable().optional(),
  purchasePriceRef: centsSchema.optional(),
  minStock: z.number().int().min(0).max(1_000_000_000).optional(),
  isPerishable: z.boolean().optional()
})

export const productSearchSchema = z.object({
  query: z.string().trim().max(100).default(''),
  categoryId: idSchema.nullish(),
  includeInactive: z.boolean().default(false),
  /** Bloque 4A: solo productos en su existencia mínima o por debajo (destino del aviso de stock bajo). */
  lowStockOnly: z.boolean().default(false),
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0)
})

export const productIdSchema = z.object({ productId: idSchema })
export const setProductActiveSchema = z.object({ productId: idSchema, active: z.boolean() })
export const findByCodeSchema = z.object({ code: z.string().trim().min(1).max(48) })
export const addBarcodeSchema = z.object({
  productId: idSchema,
  code: z.string().trim().min(1).max(48),
  type: barcodeTypeSchema
})
export const barcodeIdSchema = z.object({ barcodeId: idSchema })

export type ProductCreateInput = z.input<typeof productCreateSchema>
export type ProductCreateParsed = z.output<typeof productCreateSchema>
export type ProductUpdateInput = z.infer<typeof productUpdateSchema>
export type ProductSearchInput = z.input<typeof productSearchSchema>
