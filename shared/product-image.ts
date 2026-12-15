/**
 * Bloque 4A · imágenes de producto: reglas compartidas entre Main (servicio y protocolo) y Renderer.
 * La base guarda solo el nombre `<uuid>.<ext>` que genera Main; nunca rutas ni base64.
 */
export type ProductImageExt = 'png' | 'jpg' | 'webp'

/** Tamaño máximo del archivo de imagen: 5 MB. */
export const PRODUCT_IMAGE_MAX_BYTES = 5 * 1024 * 1024

/** Esquema del protocolo de solo lectura que sirve las imágenes al Renderer. */
export const MEDIA_SCHEME = 'pos-media'
export const MEDIA_PRODUCT_HOST = 'product'

/** UUID v4 en minúsculas + extensión normalizada. Nada de separadores, `..` ni mayúsculas. */
const FILE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.(png|jpg|webp)$/

export function isProductImageFileName(value: unknown): value is string {
  return typeof value === 'string' && FILE_NAME.test(value)
}

/** URL `pos-media://product/<archivo>` de una imagen; null si no hay imagen o el nombre no es válido. */
export function productImageUrl(fileName: string | null | undefined): string | null {
  return isProductImageFileName(fileName) ? `${MEDIA_SCHEME}://${MEDIA_PRODUCT_HOST}/${fileName}` : null
}
