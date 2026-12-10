/**
 * Atajos de teclado del punto de venta (RNF-007), como lógica pura para poder probarla sin DOM.
 * UX-001: Supr y las flechas pertenecen al campo con foco cuando es editable (buscador, cantidades),
 * así que solo actúan sobre el carrito si el foco NO está en un campo de texto.
 */

export type PosShortcut = 'focusSearch' | 'pay' | 'hold' | 'openHeld' | 'removeLine' | 'selectNext' | 'selectPrev'

/** Forma mínima de un elemento del DOM que necesitamos para decidir; evita depender de lib DOM. */
interface MaybeElement {
  tagName?: unknown
  isContentEditable?: unknown
}

const EDITABLE_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT'])

/** Verdadero si el destino del evento es un campo donde el usuario escribe o elige. */
export function isEditableTarget(target: unknown): boolean {
  if (target === null || typeof target !== 'object') return false
  const el = target as MaybeElement
  if (el.isContentEditable === true) return true
  return typeof el.tagName === 'string' && EDITABLE_TAGS.has(el.tagName.toUpperCase())
}

export interface ShortcutContext {
  /** Hay un diálogo abierto: los atajos globales se desactivan. */
  dialogOpen: boolean
  /** El carrito tiene al menos una línea. */
  hasItems: boolean
}

/** Traduce una tecla en una acción del POS, o null si la tecla no le corresponde al POS. */
export function resolvePosShortcut(event: { key: string; target: unknown }, ctx: ShortcutContext): PosShortcut | null {
  if (ctx.dialogOpen) return null
  switch (event.key) {
    case 'F2':
      return 'focusSearch'
    case 'F12':
      return 'pay'
    case 'F4':
      return 'hold'
    case 'F6':
      return 'openHeld'
  }
  if (!ctx.hasItems || isEditableTarget(event.target)) return null
  switch (event.key) {
    case 'Delete':
      return 'removeLine'
    case 'ArrowDown':
      return 'selectNext'
    case 'ArrowUp':
      return 'selectPrev'
    default:
      return null
  }
}

/** UX-002: vaciar un carrito con artículos exige confirmación explícita. */
export function clearCartAction(itemCount: number): 'confirm' | 'reset' {
  return itemCount > 0 ? 'confirm' : 'reset'
}
