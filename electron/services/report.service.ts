import { lineAmount } from '@shared/money'
import { salesReportSchema } from '@shared/schemas'
import type {
  ReportCashierRow,
  ReportDayRow,
  ReportFigures,
  ReportPaymentRow,
  ReportProductRow,
  SalesReportDto
} from '@shared/types'
import type { ReportRefundMovement, ReportRepository, ReportScope } from '../database/repositories/report.repository'
import { addDays, localDate, startOfLocalDayUtc } from '../lib/time'
import type { AccessService } from './access.service'
import type { ServiceContext } from './context'
import { forbidden } from './errors'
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

  sales(actorId: number, input: unknown): SalesReportDto {
    const data = salesReportSchema.parse(input)
    const actor = this.access.requireAny(actorId, ['reports.global', 'reports.own'])
    const global = actor.permissions.has('reports.global')
    if (!global && data.userId !== null && data.userId !== actor.userId) throw forbidden('Solo puedes consultar tus ventas')
    const userId = global ? data.userId : actor.userId
    const tz = this.settings.get('app.timezone')
    const scope: ReportScope = {
      fromIso: startOfLocalDayUtc(data.from, tz),
      toIso: startOfLocalDayUtc(addDays(data.to, 1), tz),
      userId
    }
    const day = (iso: string) => localDate(new Date(iso), tz)

    const totals = emptyFigures()
    const byDay = new Map<string, ReportFigures>()
    const byCashier = new Map<number, ReportCashierRow>()
    const dayOf = (d: string) => byDay.get(d) ?? byDay.set(d, emptyFigures()).get(d)!
    const cashierOf = (id: number, name: string) =>
      byCashier.get(id) ?? byCashier.set(id, { userId: id, userName: name, ...emptyFigures() }).get(id)!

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
    const topProducts = [...products.values()]
      .map((p) => ({ ...p, profit: p.net - p.cost }))
      .sort((a, b) => b.net - a.net || a.productName.localeCompare(b.productName))
      .slice(0, data.topProducts)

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
    const cashiers = [...byCashier.values()].map((c) => ({ ...c, ...close(c) })).sort((a, b) => b.net - a.net)

    return {
      from: data.from,
      to: data.to,
      timezone: tz,
      userId,
      userName: userId === null ? null : (this.ctx.repos.users.findById(userId)?.fullName ?? null),
      totals: { ...totals, cancelledCount: cancelled.count, cancelledTotal: cancelled.total, wasteCost: costs.waste },
      byDay: days,
      byCashier: cashiers,
      topProducts,
      byPayment,
      registers: this.repo.registers(scope)
    }
  }
}
