import { z } from 'zod'
import { idSchema } from './common'

export const usernameSchema = z
  .string()
  .trim()
  .min(3, 'El usuario debe tener al menos 3 caracteres')
  .max(40)
  .regex(/^[a-zA-Z0-9._-]+$/, 'Usa solo letras, números, punto, guion o guion bajo')

/** Política: 8 a 128 caracteres, al menos una letra y un número. */
export const passwordSchema = z
  .string()
  .min(8, 'La contraseña debe tener al menos 8 caracteres')
  .max(128)
  .regex(/[A-Za-zÁÉÍÓÚÜÑáéíóúüñ]/, 'La contraseña debe incluir al menos una letra')
  .regex(/\d/, 'La contraseña debe incluir al menos un número')

export const fullNameSchema = z.string().trim().min(3, 'Escribe el nombre completo').max(120)

export const setupSchema = z.object({
  username: usernameSchema,
  fullName: fullNameSchema,
  password: passwordSchema
})

export const loginSchema = z.object({
  username: z.string().trim().min(1, 'Escribe tu usuario').max(40),
  password: z.string().min(1, 'Escribe tu contraseña').max(128)
})

export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: passwordSchema
})

export const recoverSchema = z.object({
  username: z.string().trim().min(1).max(40),
  recoveryCode: z.string().trim().min(10).max(40),
  newPassword: passwordSchema
})

/** Autorización en la misma pantalla (RF-002): credenciales de quien tiene el permiso. */
export const authorizationSchema = z.object({
  username: z.string().trim().min(1).max(40),
  password: z.string().min(1).max(128)
})

export const userIdSchema = z.object({ userId: idSchema })

export type SetupInput = z.infer<typeof setupSchema>
export type LoginInput = z.infer<typeof loginSchema>
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>
export type RecoverInput = z.infer<typeof recoverSchema>
