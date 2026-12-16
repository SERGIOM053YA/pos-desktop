import type { LicenseState, LicenseStatus, LicenseType } from '@shared/types'

/** Bloque 4C: textos de licencia compartidos por la barra del Shell y la pantalla de Licencia. */
export const LICENSE_TYPE_LABEL: Record<LicenseType, string> = {
  trial: 'Prueba 30 días',
  owner_permanent: 'Permanente (Dueño)',
  monthly: 'Mensual',
  annual: 'Anual'
}

export const LICENSE_STATE_LABEL: Record<LicenseState, string> = {
  active: 'Activa',
  grace: 'En gracia',
  read_only: 'Solo lectura',
  clock_tampered: 'Reloj alterado'
}

export type BannerTone = 'danger' | 'warning'

/** Aviso del Shell: ≤ 7 días para vencer, gracia, solo lectura o reloj alterado. null = sin aviso. */
export function licenseBanner(status: LicenseStatus | null): { tone: BannerTone; text: string; action: string } | null {
  if (!status) return null
  if (status.state === 'clock_tampered') {
    return { tone: 'danger', text: 'Reloj alterado: la fecha del equipo está atrasada. Solo lectura hasta corregir la fecha y hora de Windows.', action: 'Ver licencia' }
  }
  if (status.state === 'read_only') {
    return { tone: 'danger', text: `Modo solo lectura: ${status.message}`, action: 'Activar licencia' }
  }
  if (status.state === 'grace') {
    return { tone: 'warning', text: `Licencia vencida: quedan ${status.daysLeft ?? 0} día(s) de gracia antes del modo solo lectura.`, action: 'Renovar licencia' }
  }
  if (status.daysLeft !== null && status.daysLeft <= 7) {
    return {
      tone: 'warning',
      text: `${LICENSE_TYPE_LABEL[status.type]}: ${status.daysLeft === 0 ? 'vence hoy' : `vence en ${status.daysLeft} día(s)`}.`,
      action: status.type === 'trial' ? 'Activar licencia' : 'Renovar licencia'
    }
  }
  return null
}

/** Copia texto al portapapeles sin depender de permisos (Main los niega todos): selección + execCommand. */
export async function copyText(text: string, source?: HTMLInputElement | null): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // Permiso denegado: se usa la copia clásica.
  }
  if (source) {
    source.focus()
    source.select()
    try {
      return document.execCommand('copy')
    } catch {
      return false
    }
  }
  return false
}
