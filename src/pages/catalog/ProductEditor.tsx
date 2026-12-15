import { useEffect, useRef, useState, type ChangeEvent } from 'react'
import { ImagePlus, Star, Trash2, Wand2, X } from 'lucide-react'
import { toast } from 'sonner'
import { centsToInput, parseMoney } from '@shared/money'
import type { BarcodeDto, ProductDetailDto, UnitDto } from '@shared/types'
import { fromBaseQty, toBaseQty } from '@shared/units'
import { useSession } from '@/app/session'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { ProductThumb } from '@/components/ProductThumb'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Alert, Badge, Field, Input, Select, Textarea } from '@/components/ui/primitives'
import { api, call } from '@/lib/api'
import { useAction, useLoad } from '@/lib/hooks'

type BarcodeType = BarcodeDto['type']

interface FormState {
  name: string
  description: string
  internalCode: string
  categoryId: string
  unitId: string
  salePrice: string
  wholesalePrice: string
  purchasePriceRef: string
  minStock: string
  isPerishable: boolean
  barcode: string
  barcodeType: BarcodeType
  generateInternalBarcode: boolean
}

const emptyForm = (unitId: string, code?: string): FormState => ({
  name: '',
  description: '',
  internalCode: '',
  categoryId: '',
  unitId,
  salePrice: '',
  wholesalePrice: '',
  purchasePriceRef: '',
  minStock: '0',
  isPerishable: false,
  barcode: code ?? '',
  barcodeType: code && /^\d{13}$/.test(code) ? 'EAN13' : code && /^\d{12}$/.test(code) ? 'UPCA' : 'CODE128',
  generateInternalBarcode: !code
})

const fromProduct = (p: ProductDetailDto): FormState => ({
  name: p.name,
  description: p.description ?? '',
  internalCode: p.internalCode,
  categoryId: p.categoryId ? String(p.categoryId) : '',
  unitId: String(p.unitId),
  salePrice: centsToInput(p.salePrice),
  wholesalePrice: p.wholesalePrice === null ? '' : centsToInput(p.wholesalePrice),
  purchasePriceRef: centsToInput(p.purchasePriceRef),
  minStock: fromBaseQty(p.minStock, p.factor),
  isPerishable: p.isPerishable,
  barcode: '',
  barcodeType: 'EAN13',
  generateInternalBarcode: false
})

/** Alta y edición de productos (RF-003, RF-004, RF-005). Precios en pesos en pantalla, centavos al guardar. */
export function ProductEditor({ productId, initialBarcode, onClose }: { productId: number | null; initialBarcode?: string; onClose: (changed: boolean) => void }) {
  const { can } = useSession()
  const units = useLoad(() => call(api().catalog.units()), [])
  const categories = useLoad(() => call(api().catalog.categories({ includeInactive: false })), [])
  const [product, setProduct] = useState<ProductDetailDto | null>(null)
  const [form, setForm] = useState<FormState | null>(null)
  const [localErrors, setLocalErrors] = useState<Record<string, string>>({})
  const [changed, setChanged] = useState(false)
  const { busy, fields, message, run } = useAction()
  const canEdit = can('products.manage')
  const canPrices = can('prices.manage')
  const canBarcodes = can('barcodes.manage')
  const [stagedImage, setStagedImage] = useState<string | null>(null)
  const [imageBusy, setImageBusy] = useState(false)
  const [confirmRemoveImage, setConfirmRemoveImage] = useState(false)
  // Imagen preparada para un alta que aún no se guarda: se descarta si el diálogo se cierra sin registrar.
  const stagedRef = useRef<string | null>(null)

  useEffect(
    () => () => {
      const pending = stagedRef.current
      stagedRef.current = null
      if (pending) void api().products.discardImage({ fileName: pending })
    },
    []
  )

  useEffect(() => {
    if (productId === null) {
      if (units.data) setForm(emptyForm(String(units.data[0]?.id ?? ''), initialBarcode))
      return
    }
    void call(api().products.get({ productId })).then((p) => {
      setProduct(p)
      setForm(fromProduct(p))
    })
  }, [productId, units.data, initialBarcode])

  if (!form) return null
  const unit: UnitDto | undefined = units.data?.find((u) => String(u.id) === form.unitId)
  const factor = unit?.factor ?? 1
  const set = (k: keyof FormState) => (e: ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) =>
    setForm({ ...form, [k]: e.target.type === 'checkbox' ? (e.target as HTMLInputElement).checked : e.target.value })

  /** Convierte la captura a enteros (centavos y unidad base) sin punto flotante. */
  const parse = () => {
    const errors: Record<string, string> = {}
    const salePrice = parseMoney(form.salePrice)
    if (salePrice === null) errors.salePrice = 'Precio inválido (máximo 2 decimales)'
    const wholesalePrice = form.wholesalePrice.trim() === '' ? null : parseMoney(form.wholesalePrice)
    if (form.wholesalePrice.trim() !== '' && wholesalePrice === null) errors.wholesalePrice = 'Precio inválido'
    const purchasePriceRef = form.purchasePriceRef.trim() === '' ? 0 : parseMoney(form.purchasePriceRef)
    if (purchasePriceRef === null) errors.purchasePriceRef = 'Precio inválido'
    const minStock = /^\s*0*(\.0*)?\s*$/.test(form.minStock) ? 0 : toBaseQty(form.minStock, factor)
    if (minStock === null) errors.minStock = factor === 1 ? 'Usa piezas enteras' : 'Máximo 3 decimales'
    setLocalErrors(errors)
    if (Object.keys(errors).length > 0) return null
    return { salePrice: salePrice!, wholesalePrice, purchasePriceRef: purchasePriceRef!, minStock: minStock! }
  }

  const save = async () => {
    const numbers = parse()
    if (!numbers) return
    if (productId === null) {
      const created = await run(
        () =>
          call(
            api().products.create({
              name: form.name,
              description: form.description || null,
              internalCode: form.internalCode || null,
              categoryId: form.categoryId ? Number(form.categoryId) : null,
              unitId: Number(form.unitId),
              isPerishable: form.isPerishable,
              barcodes: form.barcode.trim() ? [{ code: form.barcode.trim(), type: form.barcodeType }] : [],
              generateInternalBarcode: form.generateInternalBarcode,
              imageFileName: stagedImage,
              ...numbers
            })
          ),
        'Producto registrado'
      )
      if (created) {
        // La imagen preparada ya pertenece al producto: no se descarta al cerrar.
        stagedRef.current = null
        onClose(true)
      }
      return
    }
    const updated = await run(
      () =>
        call(
          api().products.update({
            productId,
            name: form.name,
            description: form.description || null,
            categoryId: form.categoryId ? Number(form.categoryId) : null,
            unitId: Number(form.unitId),
            isPerishable: form.isPerishable,
            minStock: numbers.minStock,
            ...(canPrices ? { salePrice: numbers.salePrice, wholesalePrice: numbers.wholesalePrice, purchasePriceRef: numbers.purchasePriceRef } : {})
          })
        ),
      'Cambios guardados'
    )
    if (updated) onClose(true)
  }

  const barcodeAction = async (action: () => Promise<ProductDetailDto>, success: string) => {
    const p = await run(action, success)
    if (p) {
      setProduct(p)
      setChanged(true)
      setForm((f) => (f ? { ...f, barcode: '' } : f))
    }
  }

  const toggleActive = async () => {
    if (!product) return
    const p = await run(() => call(api().products.setActive({ productId: product.id, active: !product.isActive })))
    if (p) {
      toast.success(p.isActive ? 'Producto activado' : 'Producto desactivado')
      onClose(true)
    }
  }

  const replaceStaged = (fileName: string | null) => {
    const previous = stagedRef.current
    stagedRef.current = fileName
    setStagedImage(fileName)
    if (previous && previous !== fileName) void api().products.discardImage({ fileName: previous })
  }

  const pickImage = async () => {
    setImageBusy(true)
    try {
      const picked = await call(api().products.pickImage({ productId }))
      if (!picked) return
      if (picked.product) {
        setProduct(picked.product)
        setChanged(true)
        toast.success('Imagen actualizada')
      } else {
        replaceStaged(picked.fileName)
      }
    } catch (e) {
      toast.error(`No se pudo cargar la imagen: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setImageBusy(false)
    }
  }

  const removeImage = async () => {
    if (!product) {
      replaceStaged(null)
      return
    }
    setImageBusy(true)
    try {
      const p = await call(api().products.removeImage({ productId: product.id }))
      setProduct(p)
      setChanged(true)
      toast.success('Imagen quitada del producto')
    } catch (e) {
      toast.error(`No se pudo quitar la imagen: ${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setImageBusy(false)
    }
  }

  const imagePath = product ? product.imagePath : stagedImage

  const err = (k: string) => localErrors[k] ?? fields[k]
  const readOnly = !canEdit
  const unitLabel = unit ? unit.name.toLowerCase() : ''

  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose(changed)}
      title={productId === null ? 'Nuevo producto' : product?.name ?? 'Producto'}
      description={productId === null ? 'Los precios se capturan por unidad comercial e incluyen IVA.' : `Código interno ${product?.internalCode ?? ''}`}
      className="max-w-2xl"
      footer={
        <>
          {product && canEdit && (
            <Button variant="outline" className="mr-auto" onClick={toggleActive} disabled={busy}>
              {product.isActive ? 'Desactivar' : 'Activar'}
            </Button>
          )}
          <Button variant="outline" onClick={() => onClose(changed)}>
            {readOnly ? 'Cerrar' : 'Cancelar'}
          </Button>
          {!readOnly && (
            <Button onClick={save} disabled={busy}>
              {productId === null ? 'Registrar' : 'Guardar'}
            </Button>
          )}
        </>
      }
    >
      <div className="grid gap-4">
        {message && <Alert>{message}</Alert>}
        {product && !product.isActive && <Alert tone="warning">Producto inactivo: no puede agregarse a ventas nuevas.</Alert>}
        <div className="flex items-center gap-4 rounded-lg border p-3" data-testid="product-image-section">
          <ProductThumb imagePath={imagePath} name={form.name || 'producto'} className="size-20" />
          <div className="flex flex-1 flex-col gap-2">
            <div className="text-sm font-semibold">Imagen del producto</div>
            <p className="text-xs text-muted-foreground">
              PNG, JPG o WebP de hasta 5 MB.{product ? ' En un producto existente el cambio se guarda al instante.' : ''}
            </p>
            {canEdit && (
              <div className="flex gap-2">
                <Button size="sm" variant="outline" onClick={pickImage} disabled={imageBusy || busy}>
                  <ImagePlus /> {imagePath ? 'Cambiar imagen' : 'Seleccionar imagen'}
                </Button>
                {imagePath && (
                  <Button size="sm" variant="ghost" onClick={() => (product ? setConfirmRemoveImage(true) : void removeImage())} disabled={imageBusy || busy}>
                    <X /> Quitar imagen
                  </Button>
                )}
              </div>
            )}
          </div>
        </div>
        <div className="grid grid-cols-3 gap-4">
          <Field label="Nombre" error={err('name')} className="col-span-2">
            <Input autoFocus value={form.name} onChange={set('name')} disabled={readOnly} />
          </Field>
          <Field label="Código interno" error={err('internalCode')} hint={productId === null ? 'Vacío: se genera P-000001' : undefined}>
            <Input value={form.internalCode} onChange={set('internalCode')} disabled={productId !== null} className="font-mono uppercase" />
          </Field>
        </div>
        <Field label="Descripción" error={err('description')}>
          <Textarea value={form.description} onChange={set('description')} disabled={readOnly} rows={2} />
        </Field>
        <div className="grid grid-cols-3 gap-4">
          <Field label="Categoría" error={err('categoryId')}>
            <Select value={form.categoryId} onChange={set('categoryId')} disabled={readOnly}>
              <option value="">Sin categoría</option>
              {categories.data?.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Unidad de venta" error={err('unitId')} hint={product?.hasMovements ? 'No se cambia: ya tiene movimientos' : undefined}>
            <Select value={form.unitId} onChange={set('unitId')} disabled={readOnly || Boolean(product?.hasMovements)}>
              {units.data?.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={`Existencia mínima (${unit?.code ?? ''})`} error={err('minStock')}>
            <Input value={form.minStock} onChange={set('minStock')} disabled={readOnly} inputMode="decimal" />
          </Field>
        </div>
        <div className="grid grid-cols-3 gap-4">
          <Field label={`Precio de venta por ${unitLabel}`} error={err('salePrice')}>
            <Input value={form.salePrice} onChange={set('salePrice')} disabled={readOnly || !canPrices} inputMode="decimal" placeholder="0.00" />
          </Field>
          <Field label="Precio de mayoreo" error={err('wholesalePrice')} hint="Opcional">
            <Input value={form.wholesalePrice} onChange={set('wholesalePrice')} disabled={readOnly || !canPrices} inputMode="decimal" placeholder="0.00" />
          </Field>
          <Field label="Precio de compra (referencia)" error={err('purchasePriceRef')} hint="La utilidad usa el costo real del lote">
            <Input value={form.purchasePriceRef} onChange={set('purchasePriceRef')} disabled={readOnly || !canPrices} inputMode="decimal" placeholder="0.00" />
          </Field>
        </div>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" className="size-4" checked={form.isPerishable} onChange={set('isPerishable')} disabled={readOnly} />
          Perecedero: cada entrada exige fecha de caducidad y se vende primero lo que caduca antes (FEFO)
        </label>

        <div className="rounded-lg border p-4">
          <div className="mb-3 text-sm font-semibold">Códigos de barras</div>
          {product && (
            <div className="mb-3 space-y-1.5">
              {product.barcodes.length === 0 && <p className="text-sm text-muted-foreground">Sin códigos asignados.</p>}
              {product.barcodes.map((b) => (
                <div key={b.id} className="flex items-center gap-2 text-sm">
                  <span className="font-mono">{b.code}</span>
                  <Badge tone="muted">{b.type === 'INTERNAL' ? 'Interno' : b.type}</Badge>
                  {b.isPrimary && <Badge tone="success">Principal</Badge>}
                  {canBarcodes && (
                    <span className="ml-auto flex gap-1">
                      {!b.isPrimary && (
                        <Button size="sm" variant="ghost" title="Hacer principal" onClick={() => barcodeAction(() => call(api().products.setPrimaryBarcode({ barcodeId: b.id })), 'Código principal actualizado')}>
                          <Star />
                        </Button>
                      )}
                      <Button size="sm" variant="ghost" title="Quitar" onClick={() => barcodeAction(() => call(api().products.removeBarcode({ barcodeId: b.id })), 'Código eliminado')}>
                        <Trash2 />
                      </Button>
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}
          {canBarcodes && (
            <div className="flex items-end gap-2">
              <Field label="Código" error={err('code') ?? err('barcodes')} className="flex-1">
                <Input value={form.barcode} onChange={set('barcode')} className="font-mono" placeholder="Escanea o escribe el código" />
              </Field>
              <Field label="Tipo" className="w-36">
                <Select value={form.barcodeType} onChange={set('barcodeType')}>
                  <option value="EAN13">EAN-13</option>
                  <option value="UPCA">UPC-A</option>
                  <option value="CODE128">Code 128</option>
                </Select>
              </Field>
              {product && (
                <>
                  <Button
                    variant="outline"
                    disabled={!form.barcode.trim()}
                    onClick={() => barcodeAction(() => call(api().products.addBarcode({ productId: product.id, code: form.barcode.trim(), type: form.barcodeType })), 'Código agregado')}
                  >
                    Agregar
                  </Button>
                  <Button variant="outline" onClick={() => barcodeAction(() => call(api().products.generateBarcode({ productId: product.id })), 'Código interno generado')}>
                    <Wand2 /> Generar interno
                  </Button>
                </>
              )}
            </div>
          )}
          {productId === null && canBarcodes && (
            <label className="mt-3 flex items-center gap-2 text-sm">
              <input type="checkbox" className="size-4" checked={form.generateInternalBarcode} onChange={set('generateInternalBarcode')} />
              Generar además un código interno EAN-13 (prefijo 2) para imprimir etiqueta
            </label>
          )}
        </div>
      </div>
      <ConfirmDialog
        open={confirmRemoveImage}
        title="¿Quitar la imagen del producto?"
        description="El producto se mostrará sin imagen en el catálogo y en el punto de venta. El cambio se guarda al instante."
        confirmLabel="Quitar imagen"
        onCancel={() => setConfirmRemoveImage(false)}
        onConfirm={() => {
          setConfirmRemoveImage(false)
          void removeImage()
        }}
      />
    </Dialog>
  )
}
