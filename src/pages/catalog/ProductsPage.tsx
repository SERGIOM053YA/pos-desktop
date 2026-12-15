import { useEffect, useRef, useState, type FormEvent } from 'react'
import { FileSpreadsheet, Package, Plus, ScanBarcode, Search } from 'lucide-react'
import { toast } from 'sonner'
import type { ProductDto } from '@shared/types'
import { useSession } from '@/app/session'
import type { PageProps } from '@/app/Shell'
import { ProductThumb } from '@/components/ProductThumb'
import { Button } from '@/components/ui/button'
import { Alert, Badge, Card, EmptyRow, Input, PageHeader, Select, Table, TBody, Td, Th, THead, Tr } from '@/components/ui/primitives'
import { api, call, errorMessage } from '@/lib/api'
import { useLoad } from '@/lib/hooks'
import { money, qty } from '@/lib/utils'
import { ProductEditor } from './ProductEditor'

const PAGE_SIZE = 50

export function ProductsPage({ intent }: PageProps) {
  const { can } = useSession()
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [categoryId, setCategoryId] = useState<number | null>(null)
  const [includeInactive, setIncludeInactive] = useState(false)
  // Bloque 4A: el aviso de stock bajo (sin permiso de Inventario) abre el catálogo ya filtrado.
  const [lowStockOnly, setLowStockOnly] = useState(intent?.productsFilter === 'lowStock')
  const [offset, setOffset] = useState(0)
  const [editing, setEditing] = useState<{ productId: number | null; code?: string } | null>(null)
  const [scan, setScan] = useState('')
  const [scanResult, setScanResult] = useState<{ code: string; product: ProductDto | null } | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const t = window.setTimeout(() => {
      setDebounced(query)
      setOffset(0)
    }, 200)
    return () => window.clearTimeout(t)
  }, [query])

  // RNF-007: F2 enfoca la búsqueda.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'F2') {
        e.preventDefault()
        searchRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const categories = useLoad(() => call(api().catalog.categories({ includeInactive: false })), [])
  const products = useLoad(
    () => call(api().products.search({ query: debounced, categoryId, includeInactive, lowStockOnly, limit: PAGE_SIZE, offset })),
    [debounced, categoryId, includeInactive, lowStockOnly, offset]
  )

  /** RF-005: lectura con escáner en modo teclado (termina con Enter). */
  const onScan = async (e: FormEvent) => {
    e.preventDefault()
    const code = scan.trim()
    if (!code) return
    try {
      const product = await call(api().products.findByCode({ code }))
      setScanResult({ code, product })
    } catch (err) {
      setScanResult(null)
      toast.error(errorMessage(err))
    }
    setScan('')
  }

  /** Bloque 4A: el libro se genera en Main; aquí solo se informa éxito, cancelación o error. */
  const [exporting, setExporting] = useState(false)
  const exportExcel = async () => {
    setExporting(true)
    try {
      const path = await call(api().products.exportExcel())
      if (path === null) toast.info('Exportación cancelada')
      else toast.success('Catálogo exportado a Excel', { description: path })
    } catch (err) {
      toast.error(`No se pudo exportar el catálogo: ${errorMessage(err)}`)
    } finally {
      setExporting(false)
    }
  }

  const total = products.data?.total ?? 0
  return (
    <div>
      <PageHeader
        title="Productos"
        description="Catálogo con precios, códigos de barras y existencia por lotes."
        actions={
          <>
            <Button variant="outline" onClick={() => void exportExcel()} disabled={exporting} aria-busy={exporting}>
              <FileSpreadsheet /> {exporting ? 'Exportando…' : 'Exportar Excel'}
            </Button>
            {can('products.manage') && can('prices.manage') && (
              <Button onClick={() => setEditing({ productId: null })}>
                <Plus /> Nuevo producto
              </Button>
            )}
          </>
        }
      />

      <Card className="mb-4 p-4">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative min-w-72 flex-1">
            <Search className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" />
            <Input ref={searchRef} autoFocus aria-label="Buscar productos" className="pl-9" placeholder="Buscar por nombre, descripción o código (F2)" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
          <Select
            aria-label="Filtrar por categoría"
            className="w-52"
            value={categoryId ?? ''}
            onChange={(e) => {
              setCategoryId(e.target.value ? Number(e.target.value) : null)
              setOffset(0)
            }}
          >
            <option value="">Todas las categorías</option>
            {categories.data?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="size-4" checked={includeInactive} onChange={(e) => setIncludeInactive(e.target.checked)} />
            Incluir inactivos
          </label>
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4"
              checked={lowStockOnly}
              onChange={(e) => {
                setLowStockOnly(e.target.checked)
                setOffset(0)
              }}
            />
            Solo stock mínimo
          </label>
          <form onSubmit={onScan} className="relative w-64">
            <ScanBarcode className="pointer-events-none absolute left-3 top-2.5 size-4 text-muted-foreground" />
            <Input aria-label="Escanear código de producto" className="pl-9" placeholder="Escanear código y Enter" value={scan} onChange={(e) => setScan(e.target.value)} />
          </form>
        </div>
        {scanResult && (
          <div className="mt-3">
            {scanResult.product ? (
              <Alert tone="success">
                {scanResult.code}: <strong>{scanResult.product.name}</strong> · {money(scanResult.product.salePrice)} · existencia{' '}
                {qty(scanResult.product.stock, scanResult.product.factor, scanResult.product.baseUnit, scanResult.product.unitCode)}
              </Alert>
            ) : (
              <Alert tone="warning">
                <div className="flex items-center justify-between gap-3">
                  <span>
                    Producto no registrado: <strong className="font-mono">{scanResult.code}</strong>
                  </span>
                  {can('products.manage') && can('prices.manage') && can('barcodes.manage') && (
                    <Button size="sm" onClick={() => setEditing({ productId: null, code: scanResult.code })}>
                      Darlo de alta
                    </Button>
                  )}
                </div>
              </Alert>
            )}
          </div>
        )}
      </Card>

      <Card>
        {products.error && <div className="p-4"><Alert>{products.error}</Alert></div>}
        <Table>
          <THead>
            <Tr>
              <Th className="w-14"><span className="sr-only">Imagen</span></Th>
              <Th>Código</Th>
              <Th>Producto</Th>
              <Th>Categoría</Th>
              <Th className="text-right">Precio</Th>
              <Th className="text-right">Mayoreo</Th>
              <Th className="text-right">Existencia</Th>
              <Th>Estado</Th>
            </Tr>
          </THead>
          <TBody>
            {!products.loading && products.data?.items.length === 0 && (
              <EmptyRow colSpan={8} icon={Package}>
                {debounced
                  ? 'Sin resultados para la búsqueda.'
                  : lowStockOnly
                    ? 'Ningún producto está en su stock mínimo.'
                    : 'Aún no hay productos registrados.'}
              </EmptyRow>
            )}
            {products.data?.items.map((p) => (
              <Tr key={p.id} className="cursor-pointer" onClick={() => setEditing({ productId: p.id })}>
                <Td className="w-14 py-1.5">
                  <ProductThumb imagePath={p.imagePath} name={p.name} />
                </Td>
                <Td className="font-mono text-xs">
                  {p.internalCode}
                  {p.primaryBarcode && <div className="text-muted-foreground">{p.primaryBarcode}</div>}
                </Td>
                <Td>
                  <div className="font-medium">{p.name}</div>
                  <div className="text-xs text-muted-foreground">
                    por {p.unitName.toLowerCase()}
                    {p.isPerishable && ' · perecedero'}
                  </div>
                </Td>
                <Td className="text-muted-foreground">{p.categoryName ?? '—'}</Td>
                <Td className="text-right font-medium">{money(p.salePrice)}</Td>
                <Td className="text-right text-muted-foreground">{p.wholesalePrice === null ? '—' : money(p.wholesalePrice)}</Td>
                <Td className="text-right">
                  <span className={p.stock <= p.minStock ? 'font-medium text-destructive' : ''}>{qty(p.stock, p.factor, p.baseUnit, p.unitCode)}</span>
                </Td>
                <Td>{p.isActive ? <Badge tone="success">Activo</Badge> : <Badge tone="muted">Inactivo</Badge>}</Td>
              </Tr>
            ))}
          </TBody>
        </Table>
        <div className="flex items-center justify-between border-t px-4 py-2 text-sm text-muted-foreground">
          <span>
            {total === 0 ? 0 : offset + 1}–{Math.min(offset + PAGE_SIZE, total)} de {total}
          </span>
          <div className="flex gap-2">
            <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>
              Anterior
            </Button>
            <Button size="sm" variant="outline" disabled={offset + PAGE_SIZE >= total} onClick={() => setOffset(offset + PAGE_SIZE)}>
              Siguiente
            </Button>
          </div>
        </div>
      </Card>

      {editing && (
        <ProductEditor
          productId={editing.productId}
          initialBarcode={editing.code}
          onClose={(changed) => {
            setEditing(null)
            if (changed) {
              setScanResult(null)
              void products.reload()
            }
          }}
        />
      )}
    </div>
  )
}
