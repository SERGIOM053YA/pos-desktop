import { readFile } from 'node:fs/promises'
import { MEDIA_PRODUCT_HOST, MEDIA_SCHEME } from '@shared/product-image'
import type { ProductImageStore } from './product-image.service'

const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }

/** Privilegios del esquema: estándar (URL con host) y seguro; sin fetch, CORS ni streaming. */
export const MEDIA_SCHEME_PRIVILEGES = {
  scheme: MEDIA_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false, stream: false, bypassCSP: false }
}

export type MediaResolution = { status: 200; path: string; mime: string } | { status: 400 | 403 | 404 | 405 }

/**
 * Traduce una petición `pos-media://product/<archivo>` a un archivo dentro de la carpeta de imágenes.
 * Es la única puerta del Renderer al disco: solo GET, host `product`, una sola parte de ruta con el
 * patrón exacto `<uuid>.<ext>` (sin `%`, `..`, barras, consulta ni fragmento) y archivo regular existente.
 */
export function resolveMediaRequest(url: string, method: string, store: ProductImageStore): MediaResolution {
  if (method !== 'GET' && method !== 'HEAD') return { status: 405 }
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { status: 400 }
  }
  if (parsed.protocol !== `${MEDIA_SCHEME}:`) return { status: 400 }
  if (parsed.host !== MEDIA_PRODUCT_HOST || parsed.username || parsed.password || parsed.port) return { status: 403 }
  if (parsed.search || parsed.hash) return { status: 400 }
  // Se valida la ruta tal cual llega (sin decodificar): `..%2F`, `%5C` o subcarpetas no coinciden con el patrón.
  const name = parsed.pathname.startsWith('/') ? parsed.pathname.slice(1) : ''
  const path = store.pathOf(name)
  if (!path) return { status: 404 }
  return { status: 200, path, mime: MIME[name.slice(name.lastIndexOf('.') + 1)]! }
}

/** Manejador para `protocol.handle`: responde la imagen o un estado de error sin cuerpo. */
export function createMediaHandler(store: ProductImageStore): (request: Request) => Promise<Response> {
  return async (request) => {
    const resolved = resolveMediaRequest(request.url, request.method, store)
    if (resolved.status !== 200) return new Response(null, { status: resolved.status })
    let body: Buffer
    try {
      // readFile abre y cierra el descriptor en la misma llamada: no queda ningún archivo bloqueado.
      body = await readFile(resolved.path)
    } catch {
      return new Response(null, { status: 404 })
    }
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(body), {
      status: 200,
      headers: {
        'content-type': resolved.mime,
        'content-length': String(body.length),
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store'
      }
    })
  }
}
