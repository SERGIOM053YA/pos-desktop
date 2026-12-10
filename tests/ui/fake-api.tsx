import type { ProductDto, SessionInfo } from '@shared/types'

/**
 * API del Preload simulada para pruebas de componentes. Cada método devuelve `{ ok: true, data }`
 * con lo que la prueba configure; lo no configurado responde un valor neutro.
 */
export function installFakeApi(overrides: Record<string, (input?: unknown) => unknown> = {}) {
  const calls: Array<{ path: string; input: unknown }> = []
  const defaults: Record<string, (input?: unknown) => unknown> = {
    'auth.ping': () => null,
    'auth.session': () => SESSION,
    'cash.current': () => REGISTER,
    'products.search': () => ({ items: [], total: 0 }),
    'products.findByCode': () => null,
    'sales.held': () => [],
    ...overrides
  }
  const group = (name: string) =>
    new Proxy(
      {},
      {
        get: (_t, method: string) => async (input?: unknown) => {
          const path = `${name}.${method}`
          calls.push({ path, input })
          const fn = defaults[path]
          try {
            return { ok: true, data: fn ? fn(input) : null }
          } catch (e) {
            return { ok: false, code: 'INTERNAL', message: e instanceof Error ? e.message : String(e) }
          }
        }
      }
    )
  const api = new Proxy({}, { get: (_t, name: string) => group(name) })
  ;(window as unknown as { pos: unknown }).pos = api
  return { calls }
}

export const SESSION: SessionInfo = {
  userId: 1,
  username: 'dueno',
  fullName: 'Dueño',
  roleKey: 'superadmin',
  roleName: 'Superadmin',
  permissions: ['sales.create', 'cash.open', 'cash.movements', 'reports.global', 'products.view'],
  mustChangePassword: false,
  idleTimeoutMinutes: 30,
  timezone: 'America/Mexico_City'
}

export const REGISTER = {
  id: 1,
  status: 'open',
  openedById: 1,
  openedByName: 'Dueño',
  openedAt: '2026-12-10T15:00:00.000Z',
  openingAmount: 0,
  openingNotes: null,
  closedByName: null,
  closedAt: null,
  expectedCash: null,
  countedCash: null,
  difference: null,
  confirmedTransfers: null,
  totalSales: null
}

export const product = (over: Partial<ProductDto> = {}): ProductDto =>
  ({
    id: 1,
    internalCode: 'P-000001',
    name: 'Refresco cola',
    description: null,
    categoryId: null,
    categoryName: null,
    unitId: 1,
    unitCode: 'pza',
    unitName: 'Pieza',
    baseUnit: 'piece',
    factor: 1,
    purchasePriceRef: null,
    wholesalePrice: null,
    salePrice: 2000,
    minStock: 0,
    isPerishable: false,
    isActive: true,
    stock: 50,
    primaryBarcode: '7501234567890',
    createdAt: '2026-12-10T15:00:00.000Z',
    updatedAt: '2026-12-10T15:00:00.000Z',
    ...over
  }) as ProductDto
