import { useEffect, useId, useState, type KeyboardEvent, type Ref } from 'react'
import { toast } from 'sonner'
import type { ProductDto } from '@shared/types'
import { Input } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { money } from '@/lib/utils'
import { ProductThumb } from './ProductThumb'

/** Busca por nombre (FTS5) o por código; Enter con un código escaneado lo selecciona directo. */
export function ProductPicker({
  onPick,
  placeholder = 'Buscar producto o escanear código',
  autoFocus,
  inputRef,
  className
}: {
  onPick: (p: ProductDto) => void
  placeholder?: string
  autoFocus?: boolean
  inputRef?: Ref<HTMLInputElement>
  className?: string
}) {
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<ProductDto[]>([])
  const [open, setOpen] = useState(false)
  const [highlight, setHighlight] = useState(0)
  const listId = useId()
  const listOpen = open && results.length > 0

  useEffect(() => {
    if (query.trim().length < 2) {
      setResults([])
      return
    }
    const t = window.setTimeout(async () => {
      try {
        const r = await call(api().products.search({ query, limit: 8 }))
        setResults(r.items)
        setHighlight(0)
        setOpen(true)
      } catch {
        setResults([])
      }
    }, 150)
    return () => window.clearTimeout(t)
  }, [query])

  const pick = (p: ProductDto) => {
    onPick(p)
    setQuery('')
    setResults([])
    setOpen(false)
  }

  const onKeyDown = async (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setHighlight((h) => Math.min(h + 1, results.length - 1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setHighlight((h) => Math.max(h - 1, 0))
    } else if (e.key === 'Escape') {
      setOpen(false)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const code = query.trim()
      if (!code) return
      try {
        const exact = await call(api().products.findByCode({ code }))
        if (exact) return pick(exact)
      } catch (err) {
        toast.error(errorMessage(err))
        return
      }
      const chosen = results[highlight]
      if (chosen) pick(chosen)
      else toast.warning(`Producto no registrado: ${code}`)
    }
  }

  return (
    <div className="relative">
      <Input
        ref={inputRef}
        aria-label={placeholder}
        role="combobox"
        aria-expanded={listOpen}
        aria-autocomplete="list"
        aria-controls={listOpen ? listId : undefined}
        aria-activedescendant={listOpen && results[highlight] ? `${listId}-${highlight}` : undefined}
        className={className}
        autoFocus={autoFocus}
        value={query}
        placeholder={placeholder}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={onKeyDown}
        onFocus={() => results.length && setOpen(true)}
        onBlur={() => window.setTimeout(() => setOpen(false), 150)}
      />
      {open && results.length > 0 && (
        <div className="absolute z-30 mt-1 max-h-72 w-full overflow-auto rounded-lg border bg-card py-1 shadow-raised" id={listId} role="listbox" aria-label="Resultados de la búsqueda">
          {results.map((p, i) => (
            <button
              key={p.id}
              type="button"
              id={`${listId}-${i}`}
              tabIndex={-1}
              role="option"
              aria-selected={i === highlight}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(p)}
              className={`flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-sm ${i === highlight ? 'bg-primary-soft' : 'hover:bg-muted'}`}
            >
              <span className="flex min-w-0 items-center gap-2.5">
                {/* Bloque 4A: miniatura en los resultados de búsqueda. */}
                <ProductThumb imagePath={p.imagePath} name={p.name} className="size-8" />
                <span className="min-w-0">
                  {p.name} <span className="text-xs text-muted-foreground">{p.internalCode}</span>
                  {!p.isActive && <span className="ml-1 text-xs text-destructive">(inactivo)</span>}
                </span>
              </span>
              <span className="font-semibold tabular-nums">{money(p.salePrice)}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
