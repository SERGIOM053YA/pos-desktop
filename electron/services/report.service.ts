import { averageCents, bigDivRoundHalfUp, lineAmount, MoneyError, mulDivRoundHalfUp, sumCents } from '@shared/money'
import { INVENTORY_REPORT_PERMISSIONS } from '@shared/permissions'
import { inventoryReportSchema, salesDetailSchema, salesReportSchema } from '@shared/schemas'
import type {
  InventoryReportDto,
  InventoryReportRow,
  InventoryStockStatus,
  ReportCashierRow,
  ReportDayRow,
  ReportFigures,
  ReportPaymentRow,
  ReportProductRow,
  SalesDetailDto,
  SalesDetailTicket,
  SalesReportDto
} from '@shared/types'
import type { ReportRefundMovement, ReportRepository, ReportScope } from '../database/repositories/report.repository'
import { addDays, localDate, startOfLocalDayUtc } from '../lib/time'
import type { AccessService, Actor } from './access.service'
import type { ServiceContext } from './context'
import { AppError, forbidden } from './errors'
import type { SettingsService } from './settings.service'

const emptyFigures = (): ReportFigures => ({ salesCount: 0, gross: 0, discounts: 0, refunds: 0, net: 0, cost: 0, profit: 0 })

function close(f: ReportFigures): ReportFigures {
  f.net = f.gross - f.refunds
  f.profit = f.net - f.cost
  return f
}

/**
 * Costo que regresa a inventario y costo de la merma de cada devolución. Por lote: lo que entró
 * (`refund`) menos lo que salió como merma (`waste`) es lo reingresado; se valúa al costo del lote.
 */
export function refundCosts(movements: ReportRefundMovement[]): {
  restockedByRefund: Map<number, number>
  restockedByProduct: Map<number, number>
  waste: number
} {
  const perBatch = new Map<string, { refundId: number; productId: number; unitCost: number; factor: number; inQty: number; wasteQty: number }>()
  for (const m of movements) {
    const key = `${m.refundId}:${m.batchId}`
    const entry = perBatch.get(key) ?? { refundId: m.refundId, productId: m.productId, unitCost: m.unitCost, factor: m.factor, inQty: 0, wasteQty: 0 }
    if (m.type === 'refund') entry.inQty += m.qtyDelta
    else entry.wasteQty += -m.qtyDelta
    perBatch.set(key, entry)
  }
  const restockedByRefund = new Map<number, number>()
  const restockedByProduct = new Map<number, number>()
  let waste = 0
  for (const e of perBatch.values()) {
    const restocked = lineAmount(Math.max(0, e.inQty - e.wasteQty), e.unitCost, e.factor)
    waste += lineAmount(e.wasteQty, e.unitCost, e.factor)
    restockedByRefund.set(e.refundId, (restockedByRefund.get(e.refundId) ?? 0) + restocked)
    restockedByProduct.set(e.productId, (restockedByProduct.get(e.productId) ?? 0) + restocked)
  }
  return { restockedByRefund, restockedByProduct, waste }
}

/**
 * Reportes de ventas y utilidad (RF-012). La utilidad es venta neta (cobrado − devoluciones) menos el
 * costo de los lotes realmente consumidos (`sale_detail_batches.cost_amount`), descontando el costo de lo
 * que regresó a inventario. Las ventas canceladas no cuentan. Los días se cortan en la zona horaria del
 * negocio (RNF-008): una venta a las 23:30 de México cuenta en ese día aunque en UTC ya sea el siguiente.
 * Las devoluciones cuentan el día en que se registran y se atribuyen al vendedor de la venta original.
 */
export class ReportService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly settings: SettingsService,
    private readonly repo: ReportRepository
  ) {}

  /**
   * Permiso y alcance de un reporte de ventas. Con reports.own el vendedor queda fijado al usuario
   * autenticado; pedir a otro cajero es FORBIDDEN. El rango se corta en días locales (RNF-008).
   */
  private salesScope(actorId: number, data: { from: string; to: string; userId: number | null }): { actor: Actor; scope: ReportScope; tz: string } {
    const actor = this.access.requireAny(actorId, ['reports.global', 'reports.own'])
    const global = actor.permissions.has('reports.global')
    if (!global && data.userId !== null && data.userId !== actor.userId) throw forbidden('Solo puedes consultar tus ventas')
    const tz = this.settings.get('app.timezone')
    const scope: ReportScope = {
      fromIso: startOfLocalDayUtc(data.from, tz),
      toIso: startOfLocalDayUtc(addDays(data.to, 1), tz),
      userId: global ? data.userId : actor.userId
    }
    return { actor, scope, tz }
  }

  private userName(userId: number | null): string | null {
    return userId === null ? null : (this.ctx.repos.users.findById(userId)?.fullName ?? null)
  }

  /**
   * Ronda 2 (ALTO 1): los cortes de caja suman todo lo cobrado en la caja, de cualquier cajero, así que
   * solo se entregan con reports.global. Con reports.own no hay cortes (ni en pantalla ni en Excel).
   */
  requireGlobal(actorId: number): Actor {
    return this.access.require(actorId, 'reports.global')
  }

  sales(actorId: number, input: unknown): SalesReportDto {
    const data = salesReportSchema.parse(input)
    const { actor, scope, tz } = this.salesScope(actorId, data)
    const userId = scope.userId
    const day = (iso: string) => localDate(new Date(iso), tz)

    const totals = emptyFigures()
    const byDay = new Map<string, ReportFigures>()
    const byCashier = new Map<number, ReportCashierRow>()
    const dayOf = (d: string) => byDay.get(d) ?? byDay.set(d, emptyFigures()).get(d)!
    const cashierOf = (id: number, name: string) =>
      byCashier.get(id) ?? byCashier.set(id, { userId: id, userName: name, ...emptyFigures(), averageTicket: 0 }).get(id)!

    for (const s of this.repo.sales(scope)) {
      for (const f of [totals, dayOf(day(s.completedAt)), cashierOf(s.userId, s.userName)]) {
        f.salesCount += 1
        f.gross += s.total
        f.discounts += s.discountTotal
        f.cost += s.cost
      }
    }

    const refunds = this.repo.refunds(scope)
    const refundIds = refunds.map((r) => r.id)
    const costs = refundCosts(this.repo.refundMovements(refundIds))
    const refundsByMethod = { cash: 0, transfer: 0 }
    for (const r of refunds) {
      const restocked = costs.restockedByRefund.get(r.id) ?? 0
      refundsByMethod[r.method] += r.total
      for (const f of [totals, dayOf(day(r.createdAt)), cashierOf(r.saleUserId, r.saleUserName)]) {
        f.refunds += r.total
        f.cost -= restocked
      }
    }

    // Productos: vendido en el periodo menos lo devuelto en el periodo.
    const products = new Map<number, ReportProductRow>()
    const productOf = (r: { productId: number; productName: string; factor: number; baseUnit: ReportProductRow['baseUnit'] }) =>
      products.get(r.productId) ??
      products
        .set(r.productId, { productId: r.productId, productName: r.productName, factor: r.factor, baseUnit: r.baseUnit, qty: 0, net: 0, cost: 0, profit: 0 })
        .get(r.productId)!
    for (const d of this.repo.details(scope)) {
      const p = productOf(d)
      p.qty += d.qty
      p.net += d.lineTotal
      p.cost += d.cost
    }
    for (const item of this.repo.refundItems(refundIds)) {
      const p = productOf(item)
      p.qty -= item.qty
      p.net -= item.amount
    }
    for (const [productId, restocked] of costs.restockedByProduct) {
      const p = products.get(productId)
      if (p) p.cost -= restocked
    }
    const ranked = [...products.values()]
      .map((p) => ({ ...p, profit: p.net - p.cost }))
      .sort((a, b) => b.net - a.net || a.productName.localeCompare(b.productName))
    const topProducts = ranked.slice(0, data.topProducts)

    const byPayment: ReportPaymentRow[] = (['cash', 'transfer'] as const).map((method) => ({
      method,
      confirmed: 0,
      pending: 0,
      refunds: refundsByMethod[method]
    }))
    for (const p of this.repo.payments(scope)) {
      const row = byPayment.find((r) => r.method === p.method)!
      if (p.status === 'confirmed') row.confirmed += p.amount
      else if (p.status === 'pending') row.pending += p.amount
    }

    const cancelled = this.repo.cancelled(scope)
    close(totals)
    const days: ReportDayRow[] = [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([d, f]) => ({ day: d, ...close(f) }))
    // Bloque 4B: ticket promedio = cobrado ÷ tickets, half-up en BigInt.
    const cashiers = [...byCashier.values()]
      .map((c) => ({ ...c, ...close(c), averageTicket: averageCents(c.gross, c.salesCount) }))
      .sort((a, b) => b.net - a.net)

    return {
      from: data.from,
      to: data.to,
      timezone: tz,
      userId,
      userName: this.userName(userId),
      totals: { ...totals, cancelledCount: cancelled.count, cancelledTotal: cancelled.total, wasteCost: costs.waste },
      byDay: days,
      byCashier: cashiers,
      topProducts,
      topProductsTotal: ranked.length,
      byPayment,
      registers: actor.permissions.has('reports.global') ? this.repo.registers(scope) : []
    }
  }

  /**
   * Bloque 4B · ventas con detalle: cada ticket con sus líneas y pagos. Tres consultas acotadas al filtro
   * (sin N+1) agrupadas en memoria. Los totales vigentes no cuentan tickets cancelados; estos se suman aparte.
   */
  salesDetail(actorId: number, input: unknown): SalesDetailDto {
    const data = salesDetailSchema.parse(input)
    const { scope, tz } = this.salesScope(actorId, data)
    const tickets = new Map<number, SalesDetailTicket>()
    for (const t of this.repo.detailTickets(scope, data.status)) {
      tickets.set(t.saleId, { ...t, methods: [], cashPaid: 0, transferPaid: 0, lines: [] })
    }
    for (const p of this.repo.detailPayments(scope, data.status)) {
      const t = tickets.get(p.saleId)
      if (!t) continue
      if (p.method === 'cash') t.cashPaid += p.amount
      else t.transferPaid += p.amount
      if (!t.methods.includes(p.method)) t.methods.push(p.method)
    }
    for (const { saleId, ...line } of this.repo.detailLines(scope, data.status)) {
      tickets.get(saleId)?.lines.push(line)
    }
    const list = [...tickets.values()]
    const live = list.filter((t) => t.status !== 'cancelled')
    const cancelled = list.filter((t) => t.status === 'cancelled')
    const total = sumCents(live.map((t) => t.total))
    const refunded = sumCents(live.map((t) => t.refunded))
    return {
      from: data.from,
      to: data.to,
      timezone: tz,
      userId: scope.userId,
      userName: this.userName(scope.userId),
      status: data.status,
      tickets: list,
      totals: {
        ticketCount: live.length,
        lineCount: live.reduce((n, t) => n + t.lines.length, 0),
        subtotal: sumCents(live.map((t) => t.subtotal)),
        discounts: sumCents(live.map((t) => t.discountTotal)),
        total,
        refunded,
        net: total - refunded,
        cancelledCount: cancelled.length,
        cancelledTotal: sumCents(cancelled.map((t) => t.total))
      }
    }
  }

  /**
   * Bloque 4B · inventario valorizado. Stock vendible sin lotes caducados (DB-004); la valorización a costo
   * usa el costo real de cada lote vigente (Σ qty × costo en BigInt, un redondeo por producto) y la de venta
   * el precio vigente. Lo caducado se informa aparte y nunca se suma al stock ni al valor vendible.
   */
  inventory(actorId: number, input: unknown): InventoryReportDto {
    this.access.requireAny(actorId, INVENTORY_REPORT_PERMISSIONS)
    const data = inventoryReportSchema.parse(input ?? {})
    const today = localDate(this.ctx.clock.now(), this.settings.get('app.timezone'))
    const until = addDays(today, data.expiryDays)
    // BE-4B-001: el cálculo por producto y las sumas de las tarjetas van dentro del mismo control de desborde.
    // Un total que no cabe en un entero seguro (aunque cada producto sí quepa) también es un error controlado.
    try {
      const all: InventoryReportRow[] = this.repo.inventory(today, until, data.categoryId).map(({ costRaw, expiredCostRaw, ...r }) => {
        const costValue = bigDivRoundHalfUp(costRaw, r.factor)
        const saleValue = mulDivRoundHalfUp(r.stock, r.salePrice, r.factor)
        const status: InventoryStockStatus = r.stock <= 0 ? 'out' : r.stock <= r.minStock ? 'low' : 'ok'
        return { ...r, status, costValue, saleValue, margin: saleValue - costValue, expiredCostValue: bigDivRoundHalfUp(expiredCostRaw, r.factor) }
      })
      const rows = all.filter((r) => (data.stockStatus === 'all' ? true : data.stockStatus === 'out' ? r.status === 'out' : r.status !== 'ok'))
      const costValue = sumCents(rows.map((r) => r.costValue))
      const saleValue = sumCents(rows.map((r) => r.saleValue))
      const expiredCostValue = sumCents(rows.map((r) => r.expiredCostValue))
      return {
        today,
        expiryDays: data.expiryDays,
        categoryId: data.categoryId,
        stockStatus: data.stockStatus,
        rows,
        kpis: {
          activeSkus: rows.length,
          costValue,
          saleValue,
          margin: saleValue - costValue,
          lowStockCount: rows.filter((r) => r.status !== 'ok').length,
          outOfStockCount: rows.filter((r) => r.status === 'out').length,
          expiredBatches: rows.reduce((n, r) => n + r.expiredBatches, 0),
          expiringBatches: rows.reduce((n, r) => n + r.expiringBatches, 0),
          expiredCostValue
        }
      }
    } catch (error) {
      if (error instanceof RangeError || error instanceof MoneyError) {
        throw new AppError('CONFLICT', 'La valorización del inventario excede el rango que se puede calcular con exactitud. Revisa cantidades y costos capturados.')
      }
      throw error
    }
  }
}
