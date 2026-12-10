import { z } from 'zod'
import { idSchema } from './common'
import { fullNameSchema, passwordSchema, usernameSchema } from './auth.schema'
import { ALL_PERMISSION_KEYS } from '../permissions'

export const roleKeySchema = z.enum(['superadmin', 'admin', 'seller'])

export const createUserSchema = z.object({
  username: usernameSchema,
  fullName: fullNameSchema,
  roleKey: roleKeySchema,
  /** Contraseña temporal: el usuario deberá cambiarla al entrar. */
  temporaryPassword: passwordSchema
})

export const updateUserSchema = z.object({
  userId: idSchema,
  fullName: fullNameSchema.optional(),
  roleKey: roleKeySchema.optional()
})

export const setUserActiveSchema = z.object({ userId: idSchema, active: z.boolean() })

export const resetPasswordSchema = z.object({ userId: idSchema, temporaryPassword: passwordSchema })

export const setRolePermissionsSchema = z.object({
  roleKey: roleKeySchema,
  permissionKeys: z.array(z.enum(ALL_PERMISSION_KEYS as [string, ...string[]])).max(200)
})

export type CreateUserInput = z.infer<typeof createUserSchema>
export type UpdateUserInput = z.infer<typeof updateUserSchema>
export type SetRolePermissionsInput = z.infer<typeof setRolePermissionsSchema>
