import { formatMoney } from '@shared/money'
import { cashMovementSchema, closeRegisterSchema, openRegisterSchema, registerIdSchema, registersQuerySchema } from '@shared/schemas'
import type { CashMovementDto, CashRegisterDto, CashSummaryDto } from '@shared/types'
import type { CashRegisterRow } from '../database/repositories/cash.repository'
import type { AccessService } from './access.service'
import type { AuditService } from './audit.service'
import type { ServiceContext } from './context'
import { AppError, notFound, validation } from './errors'

/**
 * Caja (RF-011). Una sola sesión abierta por instalación (RN-013, índice único parcial), con turnos
 * consecutivos. El efectivo esperado es fondo + efectivo cobrado + entradas − salidas − devoluciones
 * en efectivo; no se cierra con transferencias pendientes, ventas en espera ni saldos por cobrar (RN-022).
 */
export class CashService {
  constructor(
    private readonly ctx: ServiceContext,
    private readonly access: AccessService,
    private readonly audit: AuditService
  ) {}

  /** Sesión abierta o error NO_OPEN_REGISTER (RN-020). Para uso dentro de transacciones. */
  openRegisterOrThrow(): CashRegisterRow {
    const row = this.ctx.repos.cash.findOpenRow()
    if (!row) throw new AppError('NO_OPEN_REGISTER', 'No hay caja abierta. Abre la caja para poder vender.')
    return row
  }

  /** Cualquier usuario con sesión puede saber si hay caja abierta (el punto de venta lo necesita). */
  current(actorId: number): CashRegisterDto | null {
    this.access.actor(actorId)
    const row = this.ctx.repos.cash.findOpenRow()
    return row ? (this.ctx.repos.cash.dto(row.id) ?? null) : null
  }

  open(actorId: number, input: unknown): CashRegisterDto {
    const data = openRegisterSchema.parse(input)
    const actor = this.access.require(actorId, 'cash.open')
    const now = this.ctx.clock.now().toISOString()
    const id = this.ctx.handle.transaction(() => {
      if (this.ctx.repos.cash.findOpenRow()) throw new AppError('CONFLICT', 'Ya hay una caja abierta')
      const registerId = this.ctx.repos.cash.insert({
        status: 'open',
        openedBy: actor.userId,
        openedAt: now,
        openingAmount: data.openingAmount,
        openingNotes: data.notes
      })
      this.audit.log({
        userId: actor.userId,
        action: 'cash.opened',
        module: 'cash',
        entity: 'cash_registers',
        entityId: registerId,
        newData: { openingAmount: data.openingAmount, notes: data.notes }
      })
      return registerId
    })
    return this.ctx.repos.cash.dto(id)!
  }

  /** Entradas y salidas de efectivo con motivo (RN-015). Una salida no puede dejar la caja en negativo. */
  addMovement(actorId: number, input: unknown): CashMovementDto {
    const data = cashMovementSchema.parse(input)
    const actor = this.access.require(actorId, 'cash.movements')
    const now = this.ctx.clock.now().toISOString()
    return this.ctx.handle.transaction(() => {
      const register = this.openRegisterOrThrow()
      if (data.type === 'out') {
        const expected = this.expectedCash(register)
        if (data.amount > expected) {
          throw new AppError('CONFLICT', `La salida supera el efectivo en caja (${formatMoney(expected)})`)
        }
      }
      const movementId = this.ctx.repos.cash.insertMovement({
        cashRegisterId: register.id,
        type: data.type,
        amount: data.amount,
        reason: data.reason,
        userId: actor.userId,
        createdAt: now
      })
      this.audit.log({
        userId: actor.userId,
        action: data.type === 'in' ? 'cash.movement_in' : 'cash.movement_out',
        module: 'cash',
        entity: 'cash_movements',
        entityId: movementId,
        newData: { cashRegisterId: register.id, type: data.type, amount: data.amount },
        reason: data.reason
      })
      return this.ctx.repos.cash.movements(register.id).find((m) => m.id === movementId)!
    })
  }

  /** Efectivo esperado en caja en este momento (para validar salidas y devoluciones). */
  expectedCash(register: CashRegisterRow): number {
    const t = this.ctx.repos.cash.totals(register.id)
    return register.openingAmount + t.cashSales + t.movementsIn - t.movementsOut - t.cashRefunds
  }

  private buildSummary(registerId: number): CashSummaryDto {
    const register = this.ctx.repos.cash.dto(registerId)
    if (!register) throw notFound('La sesión de caja')
    const t = this.ctx.repos.cash.totals(registerId)
    const heldCount = this.ctx.repos.sales.heldCount(registerId)
    const balanceDueCount = this.ctx.repos.sales.withBalanceDue(registerId).length
    const blockers: string[] = []
    if (register.status === 'open') {
      if (t.pendingTransferCount > 0) blockers.push(`${t.pendingTransferCount} transferencia(s) sin verificar`)
      if (heldCount > 0) blockers.push(`${heldCount} venta(s) en espera`)
      if (balanceDueCount > 0) blockers.push(`${balanceDueCount} venta(s) con saldo por cobrar`)
    }
    return {
      register,
      cashSales: t.cashSales,
      movementsIn: t.movementsIn,
      movementsOut: t.movementsOut,
      cashRefunds: t.cashRefunds,
      expectedCash: register.openingAmount + t.cashSales + t.movementsIn - t.movementsOut - t.cashRefunds,
      confirmedTransfers: t.confirmedTransfers,
      pendingTransfers: t.pendingTransfers,
      pendingTransferCount: t.pendingTransferCount,
      salesCount: t.salesCount,
      salesTotal: t.salesTotal,
      heldCount,
      balanceDueCount,
      blockers,
      movements: this.ctx.repos.cash.movements(registerId)
    }
  }

  /** Resumen de la sesión abierta (o de una cerrada, por id). */
  summary(actorId: number, input: unknown): CashSummaryDto | null {
    const actor = this.access.requireAny(actorId, ['cash.open', 'cash.movements', 'reports.global'])
    const parsed = input == null ? null : registerIdSchema.parse(input)
    if (parsed) {
      if (!actor.permissions.has('reports.global') && !actor.permissions.has('cash.open')) {
        const open = this.ctx.repos.cash.findOpenRow()
        if (!open || open.id !== parsed.cashRegisterId) throw notFound('La sesión de caja')
      }
      return this.buildSummary(parsed.cashRegisterId)
    }
    const open = this.ctx.repos.cash.findOpenRow()
    return open ? this.buildSummary(open.id) : null
  }

  /** Corte de caja (RF-011): diferencia ≠ 0 exige observación. */
  close(actorId: number, input: unknown): CashSummaryDto {
    const data = closeRegisterSchema.parse(input)
    const actor = this.access.require(actorId, 'cash.open')
    const now = this.ctx.clock.now().toISOString()
    const registerId = this.ctx.handle.transaction(() => {
      const register = this.openRegisterOrThrow()
      const summary = this.buildSummary(register.id)
      if (summary.blockers.length > 0) {
        throw new AppError('CONFLICT', `No se puede cerrar la caja: ${summary.blockers.join(', ')}`)
      }
      const difference = data.countedCash - summary.expectedCash
      if (difference !== 0 && !data.notes) {
        throw validation(`Hay una diferencia de ${formatMoney(difference)}: escribe una observación`, {
          notes: 'Obligatoria cuando el conteo no cuadra'
        })
      }
      this.ctx.repos.cash.update(register.id, {
        status: 'closed',
        closedBy: actor.userId,
        closedAt: now,
        expectedCash: summary.expectedCash,
        countedCash: data.countedCash,
        difference,
        confirmedTransfers: summary.confirmedTransfers,
        totalSales: summary.salesTotal,
        closingNotes: data.notes
      })
      this.audit.log({
        userId: actor.userId,
        action: 'cash.closed',
        module: 'cash',
        entity: 'cash_registers',
        entityId: register.id,
        newData: {
          expectedCash: summary.expectedCash,
          countedCash: data.countedCash,
          difference,
          confirmedTransfers: summary.confirmedTransfers,
          totalSales: summary.salesTotal
        },
        reason: data.notes
      })
      return register.id
    })
    return this.buildSummary(registerId)
  }

  list(actorId: number, input: unknown): CashRegisterDto[] {
    const data = registersQuerySchema.parse(input ?? {})
    this.access.requireAny(actorId, ['cash.open', 'reports.global'])
    return this.ctx.repos.cash.list(data.limit, data.offset)
  }
}
