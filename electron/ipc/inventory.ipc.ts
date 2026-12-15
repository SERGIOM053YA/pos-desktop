import { IPC } from '@shared/ipc'
import type { HandlerDef, IpcDeps } from './handler'

/** Inventario por lotes y configuración general. */
export function inventoryHandlers({ services }: IpcDeps): HandlerDef[] {
  const { inventory, settings } = services
  return [
    { channel: IPC.inventory.batches, access: 'session', run: (c, i) => inventory.listBatches(c.userId!, i) },
    { channel: IPC.inventory.receive, access: 'session', run: (c, i) => inventory.receive(c.userId!, i) },
    { channel: IPC.inventory.adjust, access: 'session', run: (c, i) => inventory.adjust(c.userId!, i) },
    { channel: IPC.inventory.alerts, access: 'session', run: (c) => inventory.alerts(c.userId!) },
    { channel: IPC.inventory.movements, access: 'session', run: (c, i) => inventory.movements(c.userId!, i) },
    { channel: IPC.inventory.receipts, access: 'session', run: (c, i) => inventory.receipts(c.userId!, i) },
    { channel: IPC.inventory.lowStock, access: 'session', run: (c) => inventory.lowStockSummary(c.userId!) },
    {
      // Cualquier usuario con sesión lee la configuración (datos del negocio, inactividad);
      // no contiene secretos. Modificarla exige settings.manage.
      channel: IPC.settings.get,
      access: 'session',
      run: () => settings.getAll()
    },
    {
      channel: IPC.settings.update,
      access: 'session',
      run: (c, i) => settings.update(c.userId!, (i ?? {}) as Record<string, unknown>)
    }
  ]
}
