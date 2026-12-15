import { useState } from 'react'
import { ImageOff, Package } from 'lucide-react'
import { productImageUrl } from '@shared/product-image'
import { cn } from '@/lib/utils'

/**
 * Miniatura de producto servida por `pos-media://product/<archivo>`. Sin imagen (o si el archivo ya no
 * existe, p. ej. tras restaurar un respaldo antiguo) muestra un marcador limpio del mismo tamaño.
 */
export function ProductThumb({ imagePath, name, className }: { imagePath: string | null | undefined; name: string; className?: string }) {
  const url = productImageUrl(imagePath)
  const [failed, setFailed] = useState<string | null>(null)
  const broken = url !== null && failed === url
  return (
    <span
      className={cn('grid size-10 shrink-0 place-items-center overflow-hidden rounded-md border border-slate-200 bg-slate-50 text-slate-400', className)}
      data-testid="product-thumb"
      data-has-image={url !== null && !broken ? 'true' : 'false'}
    >
      {url !== null && !broken ? (
        <img src={url} alt={`Imagen de ${name}`} className="size-full object-cover" loading="lazy" draggable={false} onError={() => setFailed(url)} />
      ) : broken ? (
        <ImageOff className="size-1/2" aria-hidden />
      ) : (
        <Package className="size-1/2" aria-hidden />
      )}
    </span>
  )
}
