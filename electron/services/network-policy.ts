import { MEDIA_PRODUCT_HOST, MEDIA_SCHEME } from '@shared/product-image'

export interface NetworkPolicyOptions {
  isDev: boolean
  /** Origen HTTPS exacto del servidor WebDAV configurado (p. ej. https://nube.ejemplo.mx); null si no hay. */
  cloudOrigin: string | null
}

/**
 * Filtro de `session.webRequest.onBeforeRequest` (sección 2.3 + Bloque 4C).
 * Sin Internet: solo recursos locales, el protocolo propio de imágenes y, en desarrollo, el servidor de Vite.
 * Bloque 4C: el único origen remoto permitido es el HTTPS exacto del WebDAV configurado, y solo para
 * peticiones del Main Process (sin `webContentsId`); la ventana del POS nunca puede llegar a él. Una
 * redirección a otro dominio pasa otra vez por este filtro y se bloquea; HTTP plano nunca se permite.
 */
export function isRequestAllowed(details: { url: string; webContentsId?: number }, options: NetworkPolicyOptions): boolean {
  const url = details.url
  if (
    url.startsWith('file://') ||
    url.startsWith('devtools://') ||
    url.startsWith('data:') ||
    url.startsWith('blob:') ||
    // Bloque 4A: solo imágenes de producto del protocolo propio (el manejador valida cada nombre).
    url.startsWith(`${MEDIA_SCHEME}://${MEDIA_PRODUCT_HOST}/`)
  ) {
    return true
  }
  if (
    options.isDev &&
    (url.startsWith('http://localhost') || url.startsWith('ws://localhost') || url.startsWith('http://127.0.0.1') || url.startsWith('ws://127.0.0.1'))
  ) {
    return true
  }
  if (options.cloudOrigin && details.webContentsId === undefined) {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      return false
    }
    return parsed.protocol === 'https:' && !parsed.username && !parsed.password && parsed.origin === options.cloudOrigin
  }
  return false
}
