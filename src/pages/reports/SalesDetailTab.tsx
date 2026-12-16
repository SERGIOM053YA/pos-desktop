import { Fragment, useState } from 'react'
import type { SaleDetailStatus, SalesDetailDto } from '@shared/types'
import { Button } from '@/components/ui/button'
import { Badge, Card, CardHeader, EmptyRow, Kpi, Table, TBody, Td, Th, THead, Tr, type BadgeTone } from '@/components/ui/primitives'
import { formatDateTime, money, qty } from '@/lib/utils'

export const STATUS_LABEL: Record<SaleDetailStatus, string> = {
  completed: 'Completada',
  partially_refunded: 'Devolución parcial',
  refunded: 'Devuelta',
  cancelled: 'Cancelada'
}

const STATUS_TONE: Record<SaleDetailStatus, BadgeTone> = {
  completed: 'success',
  partially_refunded: 'warning',
  refunded: 'warning',
  cancelled: 'danger'
}

const METHOD = { cash: 'Efectivo', transfer: 'Transferencia' } as const

/** PERF-4B-001: tickets por página en «Ventas con detalle». */
export const TICKETS_PER_PAGE = 50

/** Bloque 4B · ventas con detalle: cada ticket con sus líneas, descuento prorrateado y pagos. */
export function SalesDetailTab({ report }: { report: SalesDetailDto }) {
  const t = report.totals
  // Vuelve a la página 1 cada vez que llega un reporte nuevo (se ajusta durante el render, sin efecto).
  const [paging, setPaging] = useState({ report, page: 1 })
  if (paging.report !== report) setPaging({ report, page: 1 })
  const total = report.tickets.length
  const pages = Math.max(1, Math.ceil(total / TICKETS_PER_PAGE))
  const page = paging.report === report ? Math.min(paging.page, pages) : 1
  const first = (page - 1) * TICKETS_PER_PAGE
  const visible = report.tickets.slice(first, first + TICKETS_PER_PAGE)
  const go = (p: number) => setPaging({ report, page: Math.max(1, Math.min(pages, p)) })
  return (
    <>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Kpi label={`Tickets vigentes (${t.ticketCount})`} value={money(t.total)} accent="primary" />
        <Kpi label="Descuentos" value={money(t.discounts)} size="sm" />
        <Kpi label="Devuelto de estos tickets" value={money(t.refunded)} accent={t.refunded > 0 ? 'warning' : 'neutral'} size="sm" />
        <Kpi label={`Cancelados (${t.cancelledCount})`} value={money(t.cancelledTotal)} size="sm" />
      </div>
      <Card>
        <CardHeader
          title="Ventas con detalle"
          description="Una fila por ticket y debajo sus productos. El descuento de cada línea ya está prorrateado; los cancelados no suman a los totales."
        />
        <Table>
          <THead>
            <Tr>
              <Th>Folio</Th>
              <Th>Fecha y cajero</Th>
              <Th>Estado y pago</Th>
              <Th className="text-right">Cantidad</Th>
              <Th className="text-right">Precio</Th>
              <Th className="text-right">Descuento</Th>
              <Th className="text-right">Importe</Th>
            </Tr>
          </THead>
          <TBody>
            {report.tickets.length === 0 && <EmptyRow colSpan={7}>Sin ventas en el periodo.</EmptyRow>}
            {visible.map((k) => (
              <Fragment key={k.saleId}>
                <Tr className="bg-slate-50/70">
                  <Td className="whitespace-nowrap font-medium">{k.folio ?? `#${k.saleId}`}</Td>
                  <Td>
                    <div className="whitespace-nowrap">{formatDateTime(k.completedAt)}</div>
                    <div className="text-xs text-muted-foreground">{k.userName}</div>
                  </Td>
                  <Td>
                    <Badge tone={STATUS_TONE[k.status]}>{STATUS_LABEL[k.status]}</Badge>
                    <div className="mt-0.5 text-xs text-muted-foreground">{k.methods.map((m) => METHOD[m]).join(' + ') || '—'}</div>
                  </Td>
                  <Td />
                  <Td />
                  <Td className="whitespace-nowrap text-right tabular-nums">{money(k.discountTotal)}</Td>
                  <Td className="whitespace-nowrap text-right font-semibold tabular-nums">{money(k.total)}</Td>
                </Tr>
                {k.lines.map((l) => (
                  <Tr key={l.saleDetailId}>
                    <Td />
                    <Td colSpan={2} className="pl-6 text-muted-foreground">
                      {l.productName}
                    </Td>
                    <Td className="whitespace-nowrap text-right tabular-nums">{qty(l.qty, l.factor, l.baseUnit)}</Td>
                    <Td className="whitespace-nowrap text-right tabular-nums">{money(l.unitPrice)}</Td>
                    <Td className="whitespace-nowrap text-right tabular-nums">{money(l.discount)}</Td>
                    <Td className="whitespace-nowrap text-right tabular-nums">{money(l.lineTotal)}</Td>
                  </Tr>
                ))}
              </Fragment>
            ))}
          </TBody>
        </Table>
        {total > 0 && (
          <nav aria-label="Paginación de tickets" className="flex flex-wrap items-center justify-between gap-2 border-t px-4 py-3 text-sm">
            <span aria-live="polite" className="text-muted-foreground">
              Página {page} de {pages} · Mostrando {first + 1}–{first + visible.length} de {total} tickets
            </span>
            <div className="flex gap-2">
              <Button size="sm" variant="outline" disabled={page <= 1} onClick={() => go(page - 1)}>
                Anterior
              </Button>
              <Button size="sm" variant="outline" disabled={page >= pages} onClick={() => go(page + 1)}>
                Siguiente
              </Button>
            </div>
          </nav>
        )}
      </Card>
    </>
  )
}
